import { constants, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { DeletionTarget, OperationResult } from "../shared/types.js";
import {
  deletionIdentity,
  errorMessage,
  FileError,
  type FileSystem,
  readMounts,
  within,
} from "./filesystem.js";
import { startRenames } from "./rename.js";

// O_PATH opens the entry itself without reading it, including dangling links.
const entryFlags = 0o10000000 | constants.O_NOFOLLOW;
const big = { bigint: true } as const;
const systemPath = /^\/(?:dev|proc|sys)(?:\/|$)/;

interface Pinned {
  location: string;
  anchor: string;
  mount: string;
  stat: BigIntStats;
}

interface DeletionProgress {
  removed: number;
  complete: boolean;
}

const sameInode = (left: BigIntStats, right: BigIntStats) =>
  left.dev === right.dev && left.ino === right.ino;

async function checkLocation(node: Pinned) {
  if (await fs.readlink(node.anchor) !== node.location)
    throw new FileError("The item moved. Refresh or rescan before trying again.");
}

async function pin<T>(
  source: string,
  location: string,
  parentMount: string | undefined,
  work: (node: Pinned) => Promise<T>,
) {
  const handle = await fs.open(source, entryFlags);
  try {
    const stat = await handle.stat(big);
    const info = await fs.readFile(`/proc/self/fdinfo/${handle.fd}`, "utf8");
    const mount = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
    if (!mount || (parentMount !== undefined && mount !== parentMount))
      throw new FileError("Deletion stopped at a mount boundary.");
    const node = { location, anchor: `/proc/self/fd/${handle.fd}`, mount, stat };
    await checkLocation(node);
    return await work(node);
  } finally {
    await handle.close();
  }
}

export async function withDeletionTarget<T>(
  files: FileSystem,
  target: DeletionTarget,
  work: (parent: Pinned, entry: Pinned, name: string) => Promise<T>,
) {
  const source = files.expand(target.path);
  if (source === files.root || within(source, files.dataDir) || systemPath.test(source))
    throw new FileError("This path is protected from deletion.", 403);
  const parent = path.dirname(source);
  const mounts = await readMounts(true);
  const boundary = mounts.find((mount) => within(source, mount.path));
  if (boundary)
    throw new FileError(`The selection includes a mount point at ${boundary.path}. Select items inside it separately.`);
  if (mounts.find((mount) => within(mount.path, parent))?.ro)
    throw new FileError("This filesystem is read-only.", 403);
  if (await files.resolve(parent) !== parent)
    throw new FileError("The parent folder changed. Refresh or rescan before trying again.");

  return pin(parent, parent, undefined, async (directory) => {
    await fs.access(directory.anchor, constants.W_OK | constants.X_OK);
    const name = path.basename(source);
    return pin(path.join(directory.anchor, name), source, directory.mount, (entry) => {
      if (!target.identity || deletionIdentity(entry.stat) !== target.identity)
        throw new FileError("The selected item changed. Refresh or rescan before trying again.");
      return work(directory, entry, name);
    });
  });
}

async function remove(parent: Pinned, name: string, node: Pinned, progress: DeletionProgress): Promise<void> {
  const source = path.join(parent.anchor, name);
  if (node.stat.isDirectory()) {
    await fs.access(node.anchor, constants.R_OK | constants.W_OK | constants.X_OK);
    for (const bytes of await fs.readdir(node.anchor, { encoding: "buffer" })) {
      const child = bytes.toString();
      if (!Buffer.from(child).equals(bytes))
        throw new FileError("A filename in this folder cannot be represented exactly.");
      await pin(
        path.join(node.anchor, child),
        path.join(node.location, child),
        node.mount,
        (entry) => remove(node, child, entry, progress),
      );
    }
  }
  await checkLocation(parent);
  if (!sameInode(node.stat, await fs.lstat(source, big)))
    throw new FileError("An entry changed during deletion.");
  if (node.stat.isDirectory()) await fs.rmdir(source);
  else await fs.unlink(source);
  progress.removed++;
}

async function deleteEntry(
  parent: Pinned, entry: Pinned, name: string, authorize: () => void, progress: DeletionProgress,
) {
  // Move the selected name into a private directory first. If a replacement
  // won the race to that name, its inode will differ from the pinned selection.
  authorize();
  const staging = await fs.mkdtemp(path.join(parent.anchor, ".frost-delete-"));
  const stageName = path.basename(staging);
  const stageLocation = path.join(parent.location, stageName);
  const staged = path.join(stageLocation, name);
  try {
    await pin(staging, stageLocation, parent.mount, async (stage) => {
      const source = path.join(parent.anchor, name);
      const destination = path.join(stage.anchor, name);
      await checkLocation(parent);
      if (!sameInode(entry.stat, await fs.lstat(source, big)))
        throw new FileError("The selected item changed. Refresh or rescan before trying again.");
      authorize();
      await fs.rename(source, destination);
      try {
        await pin(destination, staged, stage.mount, async (node) => {
          if (!sameInode(entry.stat, node.stat))
            throw new FileError("The selected item was replaced before deletion.");
          await remove(stage, name, node, progress);
          progress.complete = true;
        });
      } catch (error) {
        if (progress.complete) return;
        const renames = startRenames();
        try {
          const stat = await fs.lstat(destination, big);
          const restored = await renames.move(
            { parent: stage, name }, { parent, name }, { location: staged, stat },
          );
          if (!restored)
            throw new FileError("The item could not be returned to its original filesystem.");
        } catch (restoreError) {
          if ((restoreError as NodeJS.ErrnoException).code === "ENOENT")
            throw new FileError(`${errorMessage(error)} Frost could not locate the staged item. Its last known path was ${staged}.`);
          throw new FileError(`${errorMessage(error)} Check ${staged} for the staged item and its remaining contents.`);
        } finally {
          renames.close();
        }
        throw new FileError(`${errorMessage(error)} Frost returned the staged item to ${entry.location}.`);
      }
    });
  } finally {
    await fs.rmdir(staging).catch(() => {});
  }
}

export function deleteFiles(files: FileSystem, targets: DeletionTarget[], authorize: () => void) {
  return files.exclusive(async () => {
    authorize();
    const result: OperationResult = { completed: [], errors: [] };
    for (const target of targets) {
      const progress: DeletionProgress = { removed: 0, complete: false };
      try {
        authorize();
        await withDeletionTarget(files, target, (parent, entry, name) =>
          deleteEntry(parent, entry, name, authorize, progress),
        );
      } catch (error) {
        if (!progress.complete) {
          const { removed } = progress;
          const outcome = removed === 0
            ? "No entries were permanently removed."
            : `${removed} ${removed === 1 ? "entry was" : "entries were"} permanently removed before deletion stopped.`;
          result.errors.push({ path: target.path, message: `${outcome} ${errorMessage(error)}` });
          continue;
        }
      }
      result.completed.push(target.path);
    }
    return result;
  });
}
