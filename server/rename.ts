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

// Node does not expose renameat2(RENAME_NOREPLACE). The worker pins and
// revalidates both parent directories before renaming by descriptor.
export function startRenames() {
  const worker = spawn(
    "/usr/bin/python3",
    ["-IS", fileURLToPath(new URL("./rename.py", import.meta.url))],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const lines = createInterface({ input: worker.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let failure: Error | undefined;
  const stop = (error: Error) => {
    failure = error;
    lines.close();
  };
  worker.on("error", stop);
  worker.stdin.on("error", stop);
  const folder = (dir: RenameDirectory) => [dir.location, String(dir.stat.dev), String(dir.stat.ino), dir.mount];
  return {
    close: () => worker.stdin.end(),
    async move(
      source: RenameEntry,
      dest: RenameEntry,
      node: { location: string; stat: BigIntStats },
    ) {
      if (failure) throw failure;
      const request = [
        folder(source.parent), folder(dest.parent), source.name, dest.name,
        String(node.stat.dev), String(node.stat.ino), String(node.stat.ctimeNs),
      ];
      worker.stdin.write(JSON.stringify(request) + "\n");
      const reply = await replies.next();
      if (reply.done) throw new FileError("The rename helper stopped. Check both paths before retrying.");
      if (reply.value === "EEXIST" || reply.value === "ENOTEMPTY") throw new NameConflict();
      if (reply.value === "EXDEV") return false;
      if (reply.value !== "OK")
        throw new FileError(`Could not rename ${node.location} to ${path.join(dest.parent.location, dest.name)} (${reply.value}).`);
      return true;
    },
  };
}
