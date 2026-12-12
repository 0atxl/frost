import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import {
  classify,
  deletionIdentity,
  FileError,
  mountId,
  readMounts,
  within,
  type FileSystem,
} from "./filesystem.js";
import {
  branchPageSize,
  maxBranchItems,
  type BranchItem,
  type FolderBranch,
} from "../shared/folder-map.js";

const system = /^\/(?:dev|sys|proc)(?:\/|$)/;

// A branch request never walks a subtree or stats a mounted child. Re-reading
// the prefix on "show more" avoids merging pages from different directory states.
export async function folderBranch(
  files: FileSystem,
  input: string,
  params: URLSearchParams,
  signal: AbortSignal,
): Promise<FolderBranch> {
  const location = files.expand(input);
  const root = files.expand(params.get("root") || input);
  const limit = Number(params.get("limit") ?? branchPageSize);
  const hidden = params.get("hidden") === "1";
  const pin = params.get("pin");
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > maxBranchItems ||
    !within(root, location) ||
    system.test(location) ||
    (pin && (pin === "." || pin === ".." || path.basename(pin) !== pin))
  )
    throw new FileError("Choose a folder inside this map.");
  const mounts = new Set((await readMounts(true)).map((m) => m.path));
  for (let p = location; p !== root; p = path.dirname(p)) {
    if (mounts.has(p)) throw new FileError("Open this mount separately.");
  }
  signal.throwIfAborted();
  if ((await files.resolve(location)) !== location)
    throw new FileError("Open the original folder to explore it.");
  const dir = await fs.open(
    location,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const anchor = `/proc/self/fd/${dir.fd}`;
    if ((await fs.readlink(anchor)) !== location)
      throw new FileError("This folder moved. Refresh the map.");
    const rootDir = await fs.open(
      root,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      if ((await mountId(dir.fd)) !== (await mountId(rootDir.fd)))
        throw new FileError("Open this mount separately.");
    } finally {
      await rootDir.close();
    }
    const nodes = new Map<string, BranchItem>();
    let more = false,
      skipped = 0,
      inspected = 0;
    async function read(name: string, pinned = false) {
      if (nodes.has(name) || (!pinned && !hidden && name.startsWith(".")))
        return;
      const child = path.join(location, name);
      if (child === files.dataDir) return;
      if (mounts.has(child) || system.test(child)) {
        nodes.set(name, { name, path: child, kind: "folder", excluded: true });
        return;
      }
      try {
        const stat = await fs.lstat(path.join(anchor, name), { bigint: true });
        const isSymlink = stat.isSymbolicLink();
        nodes.set(name, {
          size: stat.isFile() ? Number(stat.size) : undefined,
          name,
          path: child,
          kind: classify(name, stat.isDirectory()).kind,
          isSymlink,
          excluded: !stat.isDirectory() && !stat.isFile(),
          deletionIdentity: deletionIdentity(stat),
        });
      } catch {
        skipped++;
      }
    }
    if (pin) await read(pin, true);
    const directory = await fs.opendir(anchor);
    for await (const child of directory) {
      signal.throwIfAborted();
      if (++inspected > 4096) {
        more = true;
        break;
      }
      if (nodes.has(child.name) || (!hidden && child.name.startsWith(".")))
        continue;
      if (nodes.size >= limit) {
        more = true;
        break;
      }
      await read(child.name);
    }
    signal.throwIfAborted();
    if ((await fs.readlink(anchor)) !== location)
      throw new FileError("This folder moved. Refresh the map.");
    const items = [...nodes.values()].sort(
      (a, b) =>
        Number(b.kind === "folder") - Number(a.kind === "folder") ||
        a.name.localeCompare(b.name),
    );
    return {
      path: location,
      items,
      more,
      skipped,
      inspectionLimit: inspected > 4096,
    };
  } finally {
    await dir.close();
  }
}
