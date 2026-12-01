import * as fs from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { FileError, type FileSystem, errorMessage, readMounts, within } from "./filesystem.js";
import type { OperationControl } from "./operation-control.js";
import { OperationCanceled, type ConflictChoice, type OperationProgress, type ProgressListener } from "../shared/progress.js";
import type { OperationResult } from "../shared/types.js";
import { NameConflict, startRenames } from "./rename.js";

// Linux O_PATH pins even a symlink or special file without opening its target.
const pathFlags = 0o10000000 | constants.O_NOFOLLOW;
const chunkSize = 256 * 1024;
const big = { bigint: true } as const;
const systemPath = /^\/(?:proc|sys|dev)(?:\/|$)/;
const fdPath = (handle: fs.FileHandle) => `/proc/self/fd/${handle.fd}`;
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

interface Pinned {
  handle: fs.FileHandle;
  location: string;
  mount: string;
  stat: BigIntStats;
}
interface Entry {
  parent: Pinned;
  name: string;
}
const location = ({ parent, name }: Entry) => path.join(parent.location, name);
const anchored = ({ parent, name }: Entry) => path.join(fdPath(parent.handle), name);

async function withHandle<T>(handle: fs.FileHandle, work: (handle: fs.FileHandle) => Promise<T>) {
  try { return await work(handle); }
  finally { await handle.close(); }
}
function changed(file: string): never {
  throw new FileError(`The item changed during transfer: ${file}`);
}
function sameInode(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode;
}
function checkVersion(expected: BigIntStats, actual: BigIntStats, file: string) {
  if (!sameInode(expected, actual) || expected.size !== actual.size ||
      expected.mtimeNs !== actual.mtimeNs || expected.ctimeNs !== actual.ctimeNs ||
      expected.nlink !== actual.nlink) changed(file);
}
async function checkBinding(node: Pinned) {
  if (await fs.readlink(fdPath(node.handle)) !== node.location ||
      !sameInode(node.stat, await fs.lstat(node.location, big))) changed(node.location);
}
async function pin<T>(at: string, file: string, parentMount: string | undefined, work: (node: Pinned) => Promise<T>) {
  return withHandle(await fs.open(at, pathFlags), async (handle) => {
    const stat = await handle.stat(big);
    if (!stat.ino || !stat.nlink) throw new FileError(`Could not identify ${file}.`);
    const info = await fs.readFile(`/proc/self/fdinfo/${handle.fd}`, "utf8");
    const mount = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
    if (!mount || (parentMount !== undefined && mount !== parentMount))
      throw new FileError(`Transfer stopped at a mount boundary: ${file}`);
    const node = { handle, stat, mount, location: file };
    await checkBinding(node);
    return work(node);
  });
}
function withEntry<T>(entry: Entry, work: (node: Pinned) => Promise<T>) {
  return pin(anchored(entry), location(entry), entry.parent.mount, work);
}
function withFolder<T>(file: string, work: (node: Pinned) => Promise<T>) {
  return pin(file, file, undefined, (node) => {
    if (!node.stat.isDirectory()) throw new FileError(`Choose a folder: ${file}`);
    return work(node);
  });
}
async function names(node: Pinned) {
  const raw = await fs.readdir(fdPath(node.handle), { encoding: "buffer" });
  return raw.map((bytes) => {
    const name = bytes.toString();
    if (!Buffer.from(name).equals(bytes))
      throw new FileError(`A filename in ${node.location} cannot be represented exactly.`);
    return name;
  });
}

interface Snapshot {
  source: BigIntStats;
  output?: BigIntStats;
  children?: Map<string, Snapshot>;
  link?: Buffer;
  hash?: Buffer;
}

function numbered(name: string, directory: boolean, index: number, stemSuffix = "") {
  const ext = directory ? "" : path.extname(name);
  const suffix = stemSuffix + (index === 1 ? "" : ` (${index})`) + ext;
  let stem = name.slice(0, name.length - ext.length);
  while (stem && Buffer.byteLength(stem + suffix) > 255)
    stem = Array.from(stem).slice(0, -1).join("");
  if (Buffer.byteLength(suffix) > 255) throw new FileError("The numbered filename is too long.");
  return stem + suffix;
}

class ItemCopy {
  bytes = 0;
  entries = 0;
  created = false;
  temporaryLeft?: string;
  removed = 0;
  removing = "";
  // Removing one hard link changes the ctime/link count of its surviving names.
  private unlinked = new Map<string, BigIntStats>();
  constructor(private control: OperationControl | undefined, private advance: (n: number) => void,
    private moving: boolean, private destinationParent: Pinned,
    private rename: (source: Entry, dest: Entry, node: Pinned) => Promise<boolean>) {}

  async inspect(entry: Entry, node: Pinned): Promise<Snapshot> {
    await this.control?.checkpoint();
    this.entries++;
    const snapshot: Snapshot = { source: node.stat };
    if (node.stat.isDirectory()) {
      if (sameInode(node.stat, this.destinationParent.stat))
        throw new FileError("A folder cannot be transferred into itself.");
      snapshot.children = new Map();
      for (const name of await names(node)) {
        const child = { parent: node, name };
        snapshot.children.set(name, await withEntry(child, (held) => this.inspect(child, held)));
      }
    } else if (node.stat.isSymbolicLink()) {
      snapshot.link = await fs.readlink(anchored(entry), { encoding: "buffer" });
    } else if (node.stat.isFile()) {
      this.bytes += Number(node.stat.size);
    } else throw new FileError(`Only files, folders and symbolic links can be copied: ${node.location}`);
    checkVersion(node.stat, await fs.lstat(anchored(entry), big), node.location);
    return snapshot;
  }

  private async create<T>(top: boolean, action: () => Promise<T>) {
    try {
      const value = await action();
      if (top) this.created = true;
      return value;
    } catch (error) {
      if (top && codeOf(error) === "EEXIST") throw new NameConflict();
      throw error;
    }
  }

  private async directory(dest: Entry, top: boolean, fill: (output: Pinned) => Promise<void>) {
    // mkdir at the public name followed by open could attach to a different
    // folder renamed over our still-empty directory. Pin it before publication.
    const temporary = await fs.mkdtemp(path.join(fdPath(dest.parent.handle), ".frost-transfer-"));
    const staging = { parent: dest.parent, name: path.basename(temporary) };
    let published = false;
    let discarded = false;
    try {
      await withEntry(staging, async (held) => {
        try {
          if (!held.stat.isDirectory() || (await names(held)).length) changed(held.location);
          await this.control?.checkpoint();
          if (!await this.rename(staging, dest, held)) throw new FileError("The destination mount changed.");
          published = true;
          if (top) this.created = true;
          const output = { ...held, location: location(dest) };
          await checkBinding(output);
          await fill(output);
        } finally {
          if (!published) {
            await checkBinding(held);
            await fs.rmdir(anchored(staging));
            discarded = true;
          }
        }
      });
    } catch (error) {
      if (!published && !discarded) {
        this.temporaryLeft = location(staging);
        throw new FileError(`Inspect the temporary folder at ${this.temporaryLeft}. ${errorMessage(error)}`);
      }
      if (!top && error instanceof NameConflict) changed(location(dest));
      throw error;
    }
  }

  async copy(source: Entry, dest: Entry, snapshot: Snapshot, top = true): Promise<void> {
    await this.control?.checkpoint();
    await checkBinding(dest.parent);
    await withEntry(source, async (node) => {
      checkVersion(snapshot.source, node.stat, node.location);
      const at = anchored(dest);
      if (snapshot.children) {
        await this.directory(dest, top, async (output) => {
          for (const [name, child] of snapshot.children!)
            await this.copy({ parent: node, name }, { parent: output, name }, child, false);
          await fs.chmod(fdPath(output.handle), Number(node.stat.mode & 0o7777n));
          if (this.moving) {
            await fs.utimes(fdPath(output.handle), node.stat.atime, node.stat.mtime);
            await syncDirectory(output);
          }
          snapshot.output = await output.handle.stat(big);
        });
      } else if (snapshot.link !== undefined) {
        await this.create(top, () => fs.symlink(snapshot.link!, at));
        if (this.moving) await fs.lutimes(at, node.stat.atime, node.stat.mtime);
        snapshot.output = await fs.lstat(at, big);
      } else {
        await withHandle(await fs.open(fdPath(node.handle), "r"), async (input) => {
          const output = await this.create(top, () => fs.open(at, "wx", 0o600));
          await withHandle(output, (file) => this.copyFile(input, file, node, dest, snapshot, top));
        });
      }
      checkVersion(snapshot.source, await fs.lstat(anchored(source), big), node.location);
      checkVersion(snapshot.output!, await fs.lstat(at, big), location(dest));
    });
  }

  private async copyFile(input: fs.FileHandle, output: fs.FileHandle, node: Pinned, dest: Entry,
    snapshot: Snapshot, top: boolean) {
    const at = anchored(dest);
    const hash = this.moving ? createHash("sha256") : undefined;
    const buffer = Buffer.allocUnsafe(chunkSize);
    let written = 0n;
    let before = await output.stat(big);
    try {
      while (written < node.stat.size) {
        if (this.control && this.control.state !== "active") {
          await this.control.checkpoint();
          checkVersion(before, await fs.lstat(at, big), location(dest));
          await checkBinding(dest.parent);
        }
        const left = node.stat.size - written;
        const { bytesRead } = await input.read(buffer, 0, Number(left < BigInt(chunkSize) ? left : BigInt(chunkSize)));
        if (!bytesRead) changed(node.location);
        hash?.update(buffer.subarray(0, bytesRead));
        let offset = 0;
        while (offset < bytesRead) {
          const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset);
          if (!bytesWritten) throw new FileError("The destination stopped accepting data.");
          written += BigInt(bytesWritten);
          offset += bytesWritten;
          this.advance(bytesWritten);
        }
        before = await output.stat(big);
      }
      await this.control?.checkpoint();
      if ((await input.read(buffer, 0, 1)).bytesRead || before.size !== written) changed(node.location);
      checkVersion(before, await fs.lstat(at, big), location(dest));
      await output.chmod(Number(node.stat.mode & 0o7777n));
      if (this.moving) {
        await output.utimes(node.stat.atime, node.stat.mtime);
        await output.sync();
      }
      snapshot.hash = hash?.digest();
      snapshot.output = await output.stat(big);
    } catch (error) {
      if (error instanceof OperationCanceled) {
        // Discard only our unchanged unfinished file. Leave other
        // contents, including completed children, available for review.
        try {
          checkVersion(before, await fs.lstat(at, big), location(dest));
          await checkBinding(dest.parent);
          await fs.unlink(at);
          if (top) this.created = false;
        } catch { /* Report the partial destination. */ }
      }
      throw error;
    }
  }

  private async checkContents(entry: Entry, node: Pinned, tree: Snapshot, hashFiles: boolean) {
    if (tree.children) {
      const current = await names(node);
      if (current.length !== tree.children.size || current.some((name) => !tree.children!.has(name)))
        changed(node.location);
    } else if (tree.link !== undefined) {
      const link = await fs.readlink(anchored(entry), { encoding: "buffer" });
      if (!tree.link.equals(link)) changed(node.location);
    } else if (hashFiles) {
      const hash = createHash("sha256");
      await withHandle(await fs.open(fdPath(node.handle), "r"), async (file) => {
        const buffer = Buffer.allocUnsafe(chunkSize);
        let total = 0n;
        while (total < node.stat.size) {
          await this.control?.checkpoint();
          const { bytesRead } = await file.read(buffer, 0, buffer.length);
          if (!bytesRead) changed(node.location);
          total += BigInt(bytesRead);
          hash.update(buffer.subarray(0, bytesRead));
        }
        if (total !== node.stat.size || (await file.read(buffer, 0, 1)).bytesRead) changed(node.location);
      });
      if (!tree.hash!.equals(hash.digest())) changed(node.location);
    }
  }

  async verify(source: Entry, dest: Entry, tree: Snapshot, hashFiles: boolean): Promise<void> {
    await this.control?.checkpoint();
    await withEntry(source, (input) => withEntry(dest, async (output) => {
      checkVersion(tree.source, input.stat, input.location);
      checkVersion(tree.output!, output.stat, output.location);
      if ((input.stat.mode & 0o170000n) !== (output.stat.mode & 0o170000n) ||
          (input.stat.isFile() && input.stat.size !== output.stat.size)) changed(output.location);
      await this.checkContents(source, input, tree, hashFiles);
      await this.checkContents(dest, output, tree, hashFiles);
      for (const [name, child] of tree.children ?? [])
        await this.verify({ parent: input, name }, { parent: output, name }, child, hashFiles);
      checkVersion(tree.source, await fs.lstat(anchored(source), big), input.location);
      checkVersion(tree.output!, await fs.lstat(anchored(dest), big), output.location);
    }));
  }

  async remove(source: Entry, dest: Entry, tree: Snapshot): Promise<void> {
    this.removing = location(source);
    await this.control?.checkpoint();
    await withEntry(source, (input) => withEntry(dest, async (output) => {
      const key = `${tree.source.dev}:${tree.source.ino}`;
      const expected = this.unlinked.get(key) ?? tree.source;
      checkVersion(expected, input.stat, input.location);
      checkVersion(tree.output!, output.stat, output.location);
      if (tree.children) {
        for (const [name, child] of tree.children)
          await this.remove({ parent: input, name }, { parent: output, name }, child);
      }
      this.removing = input.location;
      do {
        await this.control?.checkpoint();
        await checkBinding(input);
        await checkBinding(output);
        checkVersion(tree.output!, await fs.lstat(anchored(dest), big), output.location);
        const current = await fs.lstat(anchored(source), big);
        // Removing our own children changed folder timestamps. rmdir still
        // rejects any newly added contents, even after this identity check.
        if (tree.children?.size) {
          if (!sameInode(expected, current)) changed(input.location);
        } else checkVersion(expected, current, input.location);
      } while (this.control && this.control.state !== "active");
      if (tree.children) await fs.rmdir(anchored(source));
      else await fs.unlink(anchored(source));
      this.removed++;
      if (!tree.children && expected.nlink > 1n) {
        const after = await input.handle.stat(big);
        if (after.nlink !== expected.nlink - 1n || after.size !== expected.size ||
            after.mtimeNs !== expected.mtimeNs || after.mode !== expected.mode) changed(input.location);
        this.unlinked.set(key, after);
      }
    }));
  }
}

async function syncDirectory(directory: Pinned) {
  await withHandle(await fs.open(fdPath(directory.handle), constants.O_RDONLY | constants.O_DIRECTORY),
    (handle) => handle.sync());
}

async function checkMounts(source: string) {
  const nested = (await readMounts(true)).find((mount) => within(source, mount.path));
  if (nested) throw new FileError(`The selection includes a mount point: ${nested.path}. Select items inside it separately.`);
}

async function remainingPath(entry: Entry, expected: BigIntStats) {
  const file = location(entry);
  try {
    await checkBinding(entry.parent);
    const now = await fs.lstat(anchored(entry), big);
    return now.dev === expected.dev && now.ino === expected.ino
      ? `Still present at ${file}.` : `Another item now occupies ${file}.`;
  } catch (error) {
    return codeOf(error) === "ENOENT" ? `No entry found at ${file}.` : `Could not inspect ${file}.`;
  }
}

class TransferBatch {
  readonly result: OperationResult = { completed: [], errors: [] };
  readonly progress: OperationProgress;
  private remembered?: ConflictChoice;
  private renames?: ReturnType<typeof startRenames>;

  move(source: Entry, dest: Entry, node: Pinned) {
    this.renames ??= startRenames();
    return this.renames.move(source, dest, node);
  }
  close() { this.renames?.close(); }

  constructor(readonly mode: "copy" | "move", total: number, readonly control: OperationControl | undefined,
    private report: ProgressListener | undefined, private interactive: boolean) {
    this.progress = { processedBytes: 0, totalBytes: null, phase: "queued", completedItems: 0, totalItems: total };
  }

  publish = (change: Partial<OperationProgress>) => {
    Object.assign(this.progress, change);
    this.report?.({ ...this.progress });
  };

  async conflict(source: string, dest: Entry) {
    if (!this.interactive || !this.control) throw new FileError(`“${dest.name}” already exists.`, 409);
    if (this.remembered) return this.remembered;
    const answer = await this.control.askConflict(source, location(dest));
    if (answer.applyToRemaining) this.remembered = answer.choice;
    return answer.choice;
  }
}

async function transferItem(files: FileSystem, batch: TransferBatch, input: string, source: Entry,
  node: Pinned, to: Pinned): Promise<"moved" | "copied" | false> {
  const { mode, result, control, progress, publish } = batch;
  // If the conflicting destination is the source entry itself, renaming it
  // would consume the very item Keep Both promised to keep.
  const inPlace = mode === "move" && sameInode(source.parent.stat, to.stat);
  const moving = mode === "move" && !inPlace;
  let tree: Snapshot | undefined;
  let rename = moving;
  const copy = new ItemCopy(control, (bytes) => publish({ processedBytes: progress.processedBytes + bytes }),
    moving, to, (source, dest, node) => batch.move(source, dest, node));
  for (let index = 1; ; index++) {
    await control?.checkpoint();
    const name = index === 1 ? source.name : numbered(source.name, node.stat.isDirectory(), index);
    const dest = { parent: to, name };
    const target = files.expand(location(dest));
    let cleaning = false;
    publish({ destination: target });
    try {
      await checkBinding(source.parent);
      await checkBinding(to);
      checkVersion(node.stat, await fs.lstat(anchored(source), big), node.location);
      // Detect a conflict before EXDEV fallback or an expensive tree walk.
      // The subsequent rename or exclusive create arbitrates races.
      try {
        await fs.lstat(anchored(dest));
        throw new NameConflict();
      } catch (error) {
        if (codeOf(error) !== "ENOENT") throw error;
      }
      if (rename) {
        do {
          await control?.checkpoint();
          if (node.stat.isDirectory()) await checkMounts(node.location);
        } while (control && control.state !== "active");
        if (await batch.move(source, dest, node)) return "moved";
        rename = false;
      }
      if (!tree) {
        publish({ phase: "preparing", transferStep: "copying" });
        tree = await copy.inspect(source, node);
        publish({ phase: "running", totalBytes: Number.isSafeInteger(copy.bytes) ? copy.bytes : null });
      }
      await copy.copy(source, dest, tree);
      if (moving) {
        publish({ transferStep: "verifying" });
        await syncDirectory(to);
        await copy.verify(source, dest, tree, true);
        // A late sibling may have taken minutes to hash. Recheck the entire
        // manifest once more before making the first destructive change.
        await copy.verify(source, dest, tree, false);
        await checkMounts(node.location);
        cleaning = true;
        publish({ transferStep: "removing" });
        await copy.remove(source, dest, tree);
      }
      if (inPlace) (result.copiedInPlace ??= []).push(input);
      return moving ? "moved" : "copied";
    } catch (error) {
      if (copy.temporaryLeft) (result.partialPaths ??= []).push(copy.temporaryLeft);
      if (error instanceof NameConflict) {
        if (index === 1) {
          const choice = await batch.conflict(node.location, dest);
          if (choice === "cancel") throw new OperationCanceled();
          if (choice === "skip") {
            (result.skipped ??= []).push(input);
            return false;
          }
          await checkMounts(node.location);
        }
        continue;
      }
      if (cleaning) {
        const sourceState = await remainingPath(source, node.stat);
        const outputState = await remainingPath(dest, tree!.output!);
        result.errors.push({ path: input, message:
          `Copy verified at ${target}. Frost removed ${copy.removed} of ${copy.entries} source entries. ` +
          `Cleanup stopped at ${copy.removing || node.location}. ${errorMessage(error)} ${sourceState} ${outputState}` });
        if (error instanceof OperationCanceled) throw error;
        return false;
      }
      if (copy.created) {
        (result.partialPaths ??= []).push(target);
        if (!(error instanceof OperationCanceled))
          throw new FileError(`Copy stopped before source cleanup. Inspect ${node.location} and ${target}. ${errorMessage(error)}`);
      }
      throw error;
    }
  }
}

export async function transferItems(files: FileSystem, paths: string[], parent: string, mode: "copy" | "move",
  report?: ProgressListener, control?: OperationControl, interactive = false, filesOnly = false): Promise<OperationResult> {
  const batch = new TransferBatch(mode, paths.length, control, report, interactive);
  try {
    const directory = await files.resolve(parent);
    if (systemPath.test(directory)) throw new FileError("System interfaces cannot be used in a transfer.");
    await withFolder(directory, async (to) => {
      for (const input of paths) {
        try {
          await control?.checkpoint();
          const source = await files.mutationPath(input, true);
          if (systemPath.test(source)) throw new FileError("System interfaces cannot be used in a transfer.");
          if (within(source, directory)) throw new FileError("A folder cannot be copied or moved into itself.");
          await checkMounts(source);
          batch.publish({ phase: "running", transferStep: undefined, processedBytes: 0,
            totalBytes: null, source, destination: directory });
          const completed = await withFolder(path.dirname(source), (from) => {
            const entry = { parent: from, name: path.basename(source) };
            return withEntry(entry, (node) => {
              if (filesOnly && !node.stat.isFile() && !node.stat.isSymbolicLink())
                throw new FileError("This shelf path no longer refers to a file.");
              return transferItem(files, batch, input, entry, node, to);
            });
          });
          if (completed) {
            batch.result.completed.push(input);
            control?.completed?.(input, completed === "moved");
            batch.publish({ completedItems: batch.result.completed.length });
          }
        } catch (error) {
          if (error instanceof OperationCanceled) {
            batch.result.canceled = true;
            break;
          }
          batch.result.errors.push({ path: input, message: errorMessage(error) });
          if (control?.cancellation.signal.aborted) {
            batch.result.canceled = true;
            break;
          }
        }
      }
    });
  } catch (error) {
    // Destination setup failed before the first item, or its descriptor
    // reported an error on close. Preserve any outcomes already delivered.
    const message = errorMessage(error);
    if (batch.result.completed.length || batch.result.errors.length || batch.result.skipped?.length)
      batch.result.errors.push({ path: parent, message });
    else for (const input of paths) batch.result.errors.push({ path: input, message });
  } finally {
    batch.close();
  }
  return batch.result;
}

async function writeNamedCopy(dest: Entry, data: Buffer) {
  const target = location(dest);
  const at = anchored(dest);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(at, "wx", 0o600);
  } catch (error) {
    if (codeOf(error) === "EEXIST") throw new NameConflict();
    throw error;
  }
  try {
    await withHandle(handle, async (file) => {
      await file.writeFile(data);
      await checkBinding(dest.parent);
      checkVersion(await file.stat(big), await fs.lstat(at, big), target);
    });
  } catch (error) {
    // There is no conditional unlink by inode. The name may now belong to
    // someone else, so leave it alone even if our write was incomplete.
    throw new FileError(`Inspect the output at ${target}. ${errorMessage(error)}`);
  }
}

async function publishCopy(files: FileSystem, parent: Pinned, baseName: string, stemSuffix: string, authorize: () => void,
  publish: (dest: Entry) => Promise<void>) {
  for (let index = 1; ; index++) {
    const name = numbered(baseName, false, index, stemSuffix);
    const dest = { parent, name };
    const target = location(dest);
    if (target === files.dataDir) continue;
    await checkBinding(parent);
    authorize();
    try {
      await publish(dest);
      return { name, path: target };
    } catch (error) {
      if (!(error instanceof NameConflict)) throw error;
    }
  }
}

async function publishStagedCopy(parent: Pinned, publish: (file: fs.FileHandle) => Promise<{ name: string; path: string }>) {
  const stage = { parent, name: `.frost-convert-${randomUUID()}` };
  const file = await fs.open(anchored(stage), "wx", 0o600);
  // The name can be replaced even while the descriptor is open. Publish by
  // descriptor and report the staging path instead of unlinking it by name.
  const warning = `Frost skipped cleanup at ${location(stage)}. Inspect this path before removing anything.`;
  try {
    const saved = await withHandle(file, publish);
    return { ...saved, warning };
  } catch (error) {
    throw new FileError(`${errorMessage(error)} ${warning}`);
  }
}

export function saveGeneratedCopy(files: FileSystem, parent: string, authorize: () => void,
  generate: () => Promise<{ name: string; data: Buffer; stemSuffix?: string; atomic?: boolean }>): Promise<{
    name: string; path: string; warning?: string;
  }> {
  return files.exclusive(async () => {
    authorize();
    const directory = await files.resolve(parent);
    if (systemPath.test(directory) || !(await files.writable(directory)))
      throw new FileError("Frost cannot write a copy in this folder.", 403);
    return withFolder(directory, async (dest) => {
      await checkBinding(dest);
      authorize();
      const { name, data, stemSuffix = "", atomic } = await generate();
      if (!name || name === "." || name === ".." || path.basename(name) !== name || name.includes("\0") ||
          stemSuffix.includes("/") || stemSuffix.includes("\0"))
        throw new FileError("Invalid output filename.");
      await checkBinding(dest);
      authorize();
      const publish = async (file: fs.FileHandle) => {
        await file.writeFile(data);
        if (atomic) await file.sync();
        const renames = startRenames(file.fd);
        try {
          return await publishCopy(files, dest, name, stemSuffix, authorize, renames.link);
        } finally {
          renames.close();
        }
      };
      // Linux O_TMPFILE stages on the destination mount without a name that
      // cleanup could accidentally remove after another process replaces it.
      let temporary: fs.FileHandle;
      try {
        temporary = await fs.open(fdPath(dest.handle), 0o20000000 | constants.O_DIRECTORY | constants.O_WRONLY, 0o600);
      } catch (error) {
        if (!["EOPNOTSUPP", "ENOTSUP", "EISDIR", "EINVAL", "ENOSYS"].includes(codeOf(error) ?? "")) throw error;
        if (atomic) return publishStagedCopy(dest, publish);
        return publishCopy(files, dest, name, stemSuffix, authorize, (entry) => writeNamedCopy(entry, data));
      }
      return withHandle(temporary, publish);
    });
  });
}

export function saveScreenshot(files: FileSystem, parent: string, png: Buffer, authorize: () => void) {
  return saveGeneratedCopy(files, parent, authorize, async () => ({ name: "Screenshot.png", data: png }));
}
