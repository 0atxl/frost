import { spawn } from "node:child_process";
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { deletionIdentity, FileError, mountId } from "./filesystem.js";

interface RenameDirectory {
  location: string;
  mount: string;
  stat: BigIntStats;
}

interface RenameEntry {
  parent: RenameDirectory;
  name: string;
}

export class NameConflict extends Error {}

export async function renameNoReplace(source: string, destination: string, identity?: string) {
  async function parent(file: string): Promise<RenameDirectory> {
    const location = path.dirname(file);
    const handle = await fs.open(location, 0o10000000 | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { return { location, stat: await handle.stat({ bigint: true }), mount: await mountId(handle.fd) }; }
    finally { await handle.close(); }
  }
  const from = await parent(source);
  const to = path.dirname(destination) === from.location ? from : await parent(destination);
  const stat = await fs.lstat(source, { bigint: true });
  if (identity !== undefined && (!identity || deletionIdentity(stat) !== identity))
    throw new FileError("The selected item changed. Refresh and select it again before renaming.", 409);
  const worker = startRenames();
  try {
    if (!await worker.move({ parent: from, name: path.basename(source) },
      { parent: to, name: path.basename(destination) }, { location: source, stat }))
      throw new FileError("The destination is on another filesystem.");
  } catch (error) {
    if (error instanceof NameConflict) throw new FileError("An item with that name already exists.", 409);
    throw error;
  } finally { worker.close(); }
}

// Node does not expose renameat2(RENAME_NOREPLACE) or linkat with flags.
// The worker pins and revalidates parent directories before publishing.
export function startRenames(unnamedFile?: number) {
  const worker = spawn(
    "/usr/bin/python3",
    ["-IS", fileURLToPath(new URL("./rename.py", import.meta.url))],
    { stdio: ["pipe", "pipe", "ignore", unnamedFile ?? "ignore"] },
  );
  const input = worker.stdin!;
  const lines = createInterface({ input: worker.stdout! });
  const replies = lines[Symbol.asyncIterator]();
  let failure: Error | undefined;
  const stop = (error: Error) => {
    failure = error;
    lines.close();
  };
  worker.on("error", stop);
  input.on("error", stop);
  const folder = (dir: RenameDirectory) => [dir.location, String(dir.stat.dev), String(dir.stat.ino), dir.mount];
  async function exchange(request: unknown) {
    if (failure) throw failure;
    input.write(JSON.stringify(request) + "\n");
    const reply = await replies.next();
    if (reply.done) throw new FileError("The rename helper stopped. Check both paths before retrying.");
    if (reply.value === "EEXIST" || reply.value === "ENOTEMPTY") throw new NameConflict();
    return reply.value;
  }
  return {
    close: () => input.end(),
    async move(
      source: RenameEntry,
      dest: RenameEntry,
      node: { location: string; stat: BigIntStats },
    ) {
      const reply = await exchange([
        folder(source.parent), folder(dest.parent), source.name, dest.name,
        String(node.stat.dev), String(node.stat.ino), String(node.stat.ctimeNs),
      ]);
      if (reply === "EXDEV") return false;
      if (reply !== "OK")
        throw new FileError(`Could not rename ${node.location} to ${path.join(dest.parent.location, dest.name)} (${reply}).`);
      return true;
    },
    async link(dest: RenameEntry) {
      const reply = await exchange([folder(dest.parent), dest.name]);
      if (reply !== "OK")
        throw new FileError(`Could not save ${path.join(dest.parent.location, dest.name)} (${reply}).`);
    },
  };
}
