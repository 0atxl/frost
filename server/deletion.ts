import { constants, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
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
import { withHoldingFolder } from "./transfer.js";
import { startRenames } from "./rename.js";

// O_PATH opens the entry itself without reading it, including dangling links.
const entryFlags = 0o10000000 | constants.O_NOFOLLOW;
const big = { bigint: true } as const;
const systemPath = /^\/(?:dev|proc|sys)(?:\/|$)/;

interface Pinned {
  handle: fs.FileHandle;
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
    const node = { handle, location, anchor: `/proc/self/fd/${handle.fd}`, mount, stat };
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

async function deleteEntry(
  files: FileSystem, parent: Pinned, entry: Pinned, name: string, authorize: () => void, progress: DeletionProgress,
) {
  const renames = startRenames();
  try {
    await withHoldingFolder(files.dataDir, { parent, name }, async (holding) => {
      const stage = { ...holding, anchor: `/proc/self/fd/${holding.handle.fd}` };
      async function claimAndRemove(from: Pinned, selected: Pinned, child: string): Promise<void> {
        authorize();
        const slot = randomUUID();
        const staged = path.join(stage.location, slot);
        try {
          if (!await renames.move({ parent: from, name: child }, { parent: stage, name: slot }, selected))
            throw new FileError("Deletion stopped at a mount boundary.");
        } catch (error) {
          const captured = await fs.lstat(path.join(stage.anchor, slot)).then(() => true,
            (reason: NodeJS.ErrnoException) => reason.code !== "ENOENT");
          if (captured) throw new FileError(`${errorMessage(error)} Check ${staged} for the claimed entry.`);
          throw error;
        }
        try {
          await pin(path.join(stage.anchor, slot), staged, stage.mount, async (captured) => {
            if (!sameInode(selected.stat, captured.stat))
              throw new FileError("The selected entry was replaced during deletion.");
            if (captured.stat.isDirectory()) {
              for (const bytes of await fs.readdir(captured.anchor, { encoding: "buffer" })) {
                const member = bytes.toString();
                if (!Buffer.from(member).equals(bytes))
                  throw new FileError("A filename in this folder cannot be represented exactly.");
                await pin(path.join(captured.anchor, member), path.join(staged, member), stage.mount,
                  (item) => claimAndRemove(captured, item, member));
              }
            }
            authorize();
            if (captured.stat.isDirectory()) await fs.rmdir(path.join(stage.anchor, slot));
            else await fs.unlink(path.join(stage.anchor, slot));
            progress.removed++;
          });
        } catch (error) {
          try {
            const stat = await fs.lstat(path.join(stage.anchor, slot), big);
            if (!await renames.move({ parent: stage, name: slot }, { parent: from, name: child }, { location: staged, stat }))
              throw new FileError("The source mount changed.");
          } catch {
            const current = await fs.readlink(stage.anchor).catch(() => stage.location);
            throw new FileError(`${errorMessage(error)} Check ${path.join(current, slot)} for remaining contents.`);
          }
          throw error;
        }
      }
      await claimAndRemove(parent, entry, name);
      progress.complete = true;
    });
  } finally { renames.close(); }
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
          deleteEntry(files, parent, entry, name, authorize, progress),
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
