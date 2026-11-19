import { spawn } from "node:child_process";
import type { BigIntStats } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { FileError } from "./filesystem.js";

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
        throw new FileError(`Could not publish the screenshot at ${path.join(dest.parent.location, dest.name)} (${reply}).`);
    },
  };
}
