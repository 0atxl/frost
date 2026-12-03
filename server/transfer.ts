import * as fs from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { FileError, deletionIdentity, type FileSystem, errorMessage, readMounts, within } from "./filesystem.js";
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
function checkClaim(before: BigIntStats, after: BigIntStats, file: string) {
  // rename changes ctime. The pre-rename handle stays open across the claim,
  // so its inode cannot be recycled. Check contents separately at the new name.
  if (!sameInode(before, after) || before.uid !== after.uid || before.gid !== after.gid ||
      before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
      before.nlink !== after.nlink) changed(file);
}
async function checkBinding(node: Pinned) {
  if (await fs.readlink(fdPath(node.handle)) !== node.location ||
      !sameInode(node.stat, await fs.lstat(node.location, big))) changed(node.location);
}
async function otherName(handle: fs.FileHandle, expectedPath: string) {
  try {
    const current = await fs.readlink(fdPath(handle));
    if (current === expectedPath) return;
    const held = await handle.stat(big);
    const named = await fs.lstat(current, big);
    if (held.dev === named.dev && held.ino === named.ino) return current;
  } catch { /* An unlinked entry or a further rename can leave no known path. */ }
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
async function checkHoldingMount(parent: Pinned) {
  const mounts = await fs.readFile("/proc/self/mountinfo", "utf8");
  const row = mounts.split("\n").find((line) => line.startsWith(`${parent.mount} `));
  const fields = row?.split(" - ")[1]?.split(" ");
  if (!fields?.[2]) throw new FileError(`Could not identify the source mount at ${parent.location}.`);
  const [type, , options] = fields;
  const flags = new Set(options.split(","));
  // A displayed mode of 0700 is insufficient on a mount that bypasses it
  // for other users, or an SMB share that synthesizes the Unix permissions.
  const sharedFuse = /^fuse(?:blk)?(?:\.|$)/.test(type) && flags.has("allow_other");
  const smb = type === "cifs" || type === "smb3";
  if ((sharedFuse && !flags.has("default_permissions")) ||
      (smb && (flags.has("noperm") || !(flags.has("unix") || flags.has("posix")))))
    throw new FileError(`Frost cannot establish owner-only staging on the mount at ${parent.location}.`);
}
async function openHoldingFolder<T>(source: Entry, work: (holding: Pinned) => Promise<T>) {
  const uid = process.geteuid!();
  const name = `.frost-transfer-hold-${uid}`;
  const entry = { parent: source.parent, name: source.name === name ? `${name}-2` : name };
  await checkBinding(entry.parent);
  await checkHoldingMount(entry.parent);
  try {
    await fs.mkdir(anchored(entry), { mode: 0o700 });
  } catch (error) {
    if (codeOf(error) !== "EEXIST")
      throw new FileError(`Could not create a private holding folder at ${location(entry)}. ${errorMessage(error)}`);
  }
  // Reuse the folder. Its own name is in a public parent and may have been
  // replaced. Only fresh, no-replace claims *inside* this pinned folder are
  // disposable. Never sweep existing entries, which may be recovery copies.
  return withEntry(entry, async (holding) => {
    if (!holding.stat.isDirectory() || holding.stat.uid !== BigInt(uid) ||
        (holding.stat.mode & 0o777n) !== 0o700n)
      throw new FileError(`Frost needs an owner-only holding folder at ${holding.location}.`);
    return work(holding);
  });
}
export function withHoldingFolder<T>(statePath: string, source: Entry, work: (holding: Pinned) => Promise<T>) {
  return withFolder(statePath, (state) => {
    const sameVolume = state.mount === source.parent.mount && state.stat.dev === source.parent.stat.dev;
    return openHoldingFolder(sameVolume ? { parent: state, name: "" } : source, work);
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

async function openUnnamed(parent: Pinned) {
  try {
    return await fs.open(fdPath(parent.handle), 0o20000000 | constants.O_DIRECTORY | constants.O_WRONLY, 0o600);
  } catch (error) {
    if (!["EOPNOTSUPP", "ENOTSUP", "EISDIR", "EINVAL", "ENOSYS"].includes(codeOf(error) ?? "")) throw error;
    return undefined;
  }
}

function moveGuard(action: "metadata" | "compare" | "unlink", node: Pinned, output: fs.FileHandle,
  source: Entry, dest: Entry, outputVersion?: bigint) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/python3", ["-IS", fileURLToPath(new URL("./move_guard.py", import.meta.url))], {
      stdio: ["pipe", "ignore", "pipe", node.handle.fd, output.fd, source.parent.handle.fd, dest.parent.handle.fd],
    });
    let message = "";
    child.stderr!.setEncoding("utf8").on("data", (part: string) => { message += part; });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() :
      reject(new FileError(message.trim() || "The move helper stopped. Inspect the source and destination.")));
    child.stdin!.on("error", () => {});
    child.stdin!.end(JSON.stringify({ action, source: source.name, destination: dest.name,
      destinationPath: location(dest),
      times: [String(node.stat.atimeNs), String(node.stat.mtimeNs)], version: String(node.stat.ctimeNs),
      outputVersion: outputVersion?.toString() }));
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
  readonly inspectPaths = new Set<string>();
  removed = 0;
  removing = "";
  constructor(private control: OperationControl | undefined, private advance: (n: number) => void,
    private moving: boolean, private destinationParent: Pinned,
    private rename: (source: Entry, dest: Entry, node: Pinned) => Promise<boolean>) {}

  async inspect(entry: Entry, node: Pinned): Promise<Snapshot> {
    await this.control?.checkpoint();
    this.entries++;
    if (this.moving && !node.stat.isDirectory() && node.stat.nlink !== 1n)
      throw new FileError(`Cross-filesystem moves cannot preserve the hard links to ${node.location}. The source was kept.`);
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
    try {
      await withEntry(staging, async (held) => {
        if (!held.stat.isDirectory() || (await names(held)).length) changed(held.location);
        await this.control?.checkpoint();
        if (!await this.rename(staging, dest, held)) throw new FileError("The destination mount changed.");
        published = true;
        if (top) this.created = true;
        const output = { ...held, location: location(dest) };
        await checkBinding(output);
        await fill(output);
      });
    } catch (error) {
      // Even an empty staging directory can have been replaced at this name.
      if (!published) this.inspectPaths.add(location(staging));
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
          if (this.moving) {
            await moveGuard("metadata", node, output.handle, source, dest);
            await syncDirectory(output);
          } else await fs.chmod(fdPath(output.handle), Number(node.stat.mode & 0o7777n));
          snapshot.output = await output.handle.stat(big);
        });
      } else if (snapshot.link !== undefined) {
        await this.create(top, () => fs.symlink(snapshot.link!, at));
        if (this.moving) await withEntry(dest, (output) => moveGuard("metadata", node, output.handle, source, dest));
        snapshot.output = await fs.lstat(at, big);
      } else {
        await withHandle(await fs.open(fdPath(node.handle), "r"), async (input) => {
          // Closing an unpublished O_TMPFILE discards exactly this output.
          const unnamed = this.control && await openUnnamed(dest.parent);
          const output = unnamed ?? await this.create(top, () => fs.open(at, "wx", 0o600));
          await withHandle(output, async (file) => {
            try {
              await this.copyFile(input, file, node, source, dest, snapshot, Boolean(unnamed));
            } catch (error) {
              if (error instanceof OperationCanceled) {
                if (unnamed) {
                  // A different program may have created the destination
                  // while our unfinished copy still had no name.
                  const occupied = await fs.lstat(at).then(() => true, (e) => codeOf(e) !== "ENOENT");
                  if (occupied) this.inspectPaths.add(location(dest));
                } else {
                  this.inspectPaths.add(location(dest));
                  const held = await otherName(file, location(dest));
                  if (held) this.inspectPaths.add(held);
                }
              }
              throw error;
            }
            if (unnamed) {
              await checkBinding(dest.parent);
              await this.control?.checkpoint();
              const publisher = startRenames(file.fd);
              try {
                await publisher.link(dest);
                if (top) this.created = true;
              } catch (error) {
                if (!top && error instanceof NameConflict) changed(location(dest));
                throw error;
              } finally { publisher.close(); }
              // Publication adds a link and changes ctime.
              snapshot.output = await file.stat(big);
            }
          });
        });
      }
      checkVersion(snapshot.source, await fs.lstat(anchored(source), big), node.location);
      checkVersion(snapshot.output!, await fs.lstat(at, big), location(dest));
    });
  }

  private async copyFile(input: fs.FileHandle, output: fs.FileHandle, node: Pinned, source: Entry, dest: Entry,
    snapshot: Snapshot, unnamed: boolean) {
    const at = anchored(dest);
    const hash = this.moving ? createHash("sha256") : undefined;
    const buffer = Buffer.allocUnsafe(chunkSize);
    let written = 0n;
    let before = await output.stat(big);
    while (written < node.stat.size) {
      if (this.control && this.control.state !== "active") {
        await this.control.checkpoint();
        if (!unnamed) checkVersion(before, await fs.lstat(at, big), location(dest));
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
    if (!unnamed) checkVersion(before, await fs.lstat(at, big), location(dest));
    if (this.moving) {
      await moveGuard("metadata", node, output, source, dest);
      await output.sync();
    } else await output.chmod(Number(node.stat.mode & 0o7777n));
    snapshot.hash = hash?.digest();
    snapshot.output = await output.stat(big);
  }

  private async checkContents(entry: Entry, node: Pinned, tree: Snapshot, hashFiles: boolean, filePath = node.location) {
    if (tree.children) {
      const current = await names(node);
      if (current.length !== tree.children.size || current.some((name) => !tree.children!.has(name)))
        changed(filePath);
    } else if (tree.link !== undefined) {
      const link = await fs.readlink(anchored(entry), { encoding: "buffer" });
      if (!tree.link.equals(link)) changed(filePath);
    } else if (hashFiles) {
      const hash = createHash("sha256");
      await withHandle(await fs.open(fdPath(node.handle), "r"), async (file) => {
        const buffer = Buffer.allocUnsafe(chunkSize);
        let total = 0n;
        while (total < node.stat.size) {
          await this.control?.checkpoint();
          const { bytesRead } = await file.read(buffer, 0, buffer.length);
          if (!bytesRead) changed(filePath);
          total += BigInt(bytesRead);
          hash.update(buffer.subarray(0, bytesRead));
        }
        if (total !== node.stat.size || (await file.read(buffer, 0, 1)).bytesRead) changed(filePath);
      });
      if (!tree.hash!.equals(hash.digest())) changed(filePath);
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

  private async reportClaim(slot: Entry) {
    const parent = await fs.readlink(fdPath(slot.parent.handle)).catch(() => slot.parent.location);
    this.inspectPaths.add(path.join(parent, slot.name));
  }

  private async claim(source: Entry, input: Pinned, holding: Pinned, originalPath: string) {
    const slot = { parent: holding, name: randomUUID() };
    try {
      if (!await this.rename(source, slot, input)) throw new FileError("The holding folder is on a different filesystem.");
      return slot;
    } catch (error) {
      if (error instanceof NameConflict) throw new FileError(`The holding name for ${originalPath} is occupied.`);
      // A lost worker reply can leave a successful claim on disk.
      const mayExist = await fs.lstat(anchored(slot)).then(() => true, (e) => codeOf(e) !== "ENOENT");
      if (mayExist) await this.reportClaim(slot);
      throw new FileError(`Could not claim ${originalPath}. ${errorMessage(error)}`);
    }
  }

  private async restore(slot: Entry, original: Entry, originalPath: string, cause: unknown) {
    try {
      // Restore the entry actually captured, even when it was a replacement.
      // A newly occupied original name always wins.
      const restored = await withEntry(slot, (held) => this.rename(slot, original, held));
      if (!restored) throw new FileError("The source mount changed.");
    } catch (error) {
      await this.reportClaim(slot);
      const reason = error instanceof NameConflict ? "The name is occupied." : errorMessage(error);
      throw new FileError(`${errorMessage(cause)} Frost could not return the claimed entry to ${originalPath}. ${reason}`);
    }
  }

  async remove(source: Entry, dest: Entry, tree: Snapshot, holding: Pinned, originalPath: string): Promise<void> {
    this.removing = originalPath;
    await this.control?.checkpoint();
    await withEntry(source, (input) => withEntry(dest, async (output) => {
      checkVersion(tree.source, input.stat, originalPath);
      checkVersion(tree.output!, output.stat, output.location);

      await this.control?.checkpoint();
      const slot = await this.claim(source, input, holding, originalPath);
      let removed = false;
      try {
        await withEntry(slot, async (held) => {
          checkClaim(input.stat, held.stat, originalPath);
          await this.checkContents(slot, held, tree, true, originalPath);
          // A writer can still hold a directory descriptor from before the
          // claim. Move each child into its own private slot before deletion.
          for (const [name, child] of tree.children ?? [])
            await this.remove({ parent: held, name }, { parent: output, name }, child, holding, path.join(originalPath, name));

          this.removing = originalPath;
          do {
            await this.control?.checkpoint();
            await checkBinding(held);
            await checkBinding(output);
            checkVersion(tree.output!, await fs.lstat(anchored(dest), big), output.location);
            const current = await held.handle.stat(big);
            if (tree.children?.size) {
              // Our child claims changed the folder's timestamps and link count.
              // rmdir below will refuse a late addition through an open descriptor.
              if (!sameInode(held.stat, current)) changed(originalPath);
            } else checkVersion(held.stat, current, originalPath);
          } while (this.control && this.control.state !== "active");

          if (held.stat.isFile()) await moveGuard("unlink", held, output.handle, slot, dest, output.stat.ctimeNs);
          else {
            await moveGuard("compare", held, output.handle, slot, dest);
            await checkBinding(output);
            checkVersion(tree.output!, await output.handle.stat(big), output.location);
            if (tree.children) await fs.rmdir(anchored(slot));
            else await fs.unlink(anchored(slot));
          }
          removed = true;
          this.removed++;
        });
      } catch (error) {
        if (!removed) {
          await this.restore(slot, source, originalPath, error);
          if (originalPath === this.removing && !(error instanceof OperationCanceled))
            throw new FileError(`${errorMessage(error)} Frost returned the claimed entry to its source folder as “${source.name}”.`);
        }
        throw error;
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

async function moveSelected(files: FileSystem, batch: TransferBatch, source: Entry, dest: Entry, node: Pinned) {
  return withHoldingFolder(files.dataDir, source, async (holding) => {
    const slot = { parent: holding, name: randomUUID() };
    try {
      if (!await batch.move(source, slot, node)) return false;
    } catch (error) {
      const captured = await fs.lstat(anchored(slot)).then(() => true, (reason) => codeOf(reason) !== "ENOENT");
      if (captured) throw new FileError(`${errorMessage(error)} Inspect ${location(slot)} for the claimed item.`);
      throw error;
    }
    let failure: unknown;
    try {
      const moved = await withEntry(slot, async (captured) => {
        checkClaim(node.stat, captured.stat, node.location);
        await batch.control?.checkpoint();
        if (captured.stat.isDirectory()) await checkMounts(captured.location);
        return batch.move(slot, dest, captured);
      });
      if (moved) return true;
    } catch (error) { failure = error; }

    // Restore even a replacement captured in the claim race. Never replace
    // anything that arrived at the original name while it was vacant.
    try {
      if (!await withEntry(slot, (captured) => batch.move(slot, source, captured)))
        throw new FileError("The source mount changed.");
      node.stat = await node.handle.stat(big);
    } catch (error) {
      const current = await otherName(node.handle, node.location);
      throw new FileError(`Could not restore ${node.location}. Inspect ${current ?? location(slot)}. ${errorMessage(error)}`);
    }
    if (failure) throw failure;
    return false;
  });
}

async function transferItem(files: FileSystem, batch: TransferBatch, input: string, source: Entry,
  node: Pinned, to: Pinned): Promise<"moved" | "copied" | false> {
  const { mode, result, control, progress, publish } = batch;
  // If the conflicting destination is the source entry itself, renaming it
  // would consume the very item Keep Both promised to keep.
  const inPlace = mode === "move" && sameInode(source.parent.stat, to.stat);
  const moving = mode === "move" && !inPlace;
  let tree: Snapshot | undefined;
  let rename = moving && node.mount === to.mount;
  const copy = new ItemCopy(control, (bytes) => publish({ processedBytes: progress.processedBytes + bytes }),
    moving, to, (source, dest, node) => batch.move(source, dest, node));
  for (let index = 1; ; index++) {
    await control?.checkpoint();
    const name = index === 1 ? source.name : numbered(source.name, node.stat.isDirectory(), index);
    const dest = { parent: to, name };
    const target = files.expand(location(dest));
    let copied = false;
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
        if (await moveSelected(files, batch, source, dest, node)) return "moved";
        rename = false;
      }
      if (!tree) {
        publish({ phase: "preparing", transferStep: "copying" });
        tree = await copy.inspect(source, node);
        publish({ phase: "running", totalBytes: Number.isSafeInteger(copy.bytes) ? copy.bytes : null });
      }
      await copy.copy(source, dest, tree);
      copied = true;
      if (moving) {
        publish({ transferStep: "verifying" });
        await syncDirectory(to);
        await copy.verify(source, dest, tree, true);
        // A late sibling may have taken minutes to hash. Recheck the entire
        // manifest once more before making the first destructive change.
        await copy.verify(source, dest, tree, false);
        cleaning = true;
        await checkMounts(node.location);
        publish({ transferStep: "removing" });
        await control?.checkpoint();
        await withHoldingFolder(files.dataDir, source, (holding) => copy.remove(source, dest, tree!, holding, node.location));
      }
      if (inPlace) (result.copiedInPlace ??= []).push(input);
      return moving ? "moved" : "copied";
    } catch (error) {
      const inspectPaths = [...copy.inspectPaths];
      copy.inspectPaths.clear();
      if (inspectPaths.length) (result.partialPaths ??= []).push(...inspectPaths);
      if (cleaning) {
        const sourceState = await remainingPath(source, node.stat);
        const outputState = await remainingPath(dest, tree!.output!);
        const movedSource = await otherName(node.handle, node.location);
        result.errors.push({ path: input, message:
          `Copy verified at ${target}. Frost removed ${copy.removed} of ${copy.entries} source entries. ` +
          `Cleanup stopped at ${copy.removing || node.location}. ${errorMessage(error)} ${sourceState} ${outputState}` +
          (movedSource && !inspectPaths.includes(movedSource) ? ` The original source is now at ${movedSource}.` : "") +
          (inspectPaths.length ? ` Inspect ${inspectPaths.join(", ")} for recovery.` : "") });
        if (error instanceof OperationCanceled || control?.cancellation.signal.aborted) throw new OperationCanceled();
        return false;
      }
      if (inspectPaths.length) result.errors.push({ path: input, message:
        `Transfer from ${node.location} to ${target}. Inspect ${inspectPaths.join(", ")}.` });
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
        if (progress.processedBytes) publish({ processedBytes: 0 });
        continue;
      }
      if (copy.created) {
        if (!inspectPaths.includes(target)) (result.partialPaths ??= []).push(target);
        const outcome = copied ? "Copy finished. Verification did not finish." : "Copy stopped before source cleanup.";
        const message = `${outcome} Inspect ${node.location} and ${target}. ${errorMessage(error)}`;
        if (!(error instanceof OperationCanceled)) throw new FileError(message);
        if (!inspectPaths.length || copied) result.errors.push({ path: input, message });
      }
      throw error;
    }
  }
}

export async function transferItems(files: FileSystem, paths: string[], parent: string, mode: "copy" | "move",
  report?: ProgressListener, control?: OperationControl, interactive = false, filesOnly = false,
  identities?: ReadonlyMap<string, string>): Promise<OperationResult> {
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
              if (identities && (!identities.get(input) || deletionIdentity(node.stat) !== identities.get(input)))
                throw new FileError("The selected item changed. Select it again before transferring it.");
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
    return await withHandle(handle, async (file) => {
      await file.writeFile(data);
      await checkBinding(dest.parent);
      const stat = await file.stat(big);
      checkVersion(stat, await fs.lstat(at, big), target);
      return stat;
    });
  } catch (error) {
    // There is no conditional unlink by inode. The name may now belong to
    // someone else, so leave it alone even if our write was incomplete.
    throw new FileError(`Inspect the output at ${target}. ${errorMessage(error)}`);
  }
}

async function publishCopy(files: FileSystem, parent: Pinned, baseName: string, stemSuffix: string, authorize: () => void,
  publish: (dest: Entry) => Promise<BigIntStats>) {
  for (let index = 1; ; index++) {
    const name = numbered(baseName, false, index, stemSuffix);
    const dest = { parent, name };
    const target = location(dest);
    if (target === files.dataDir) continue;
    await checkBinding(parent);
    authorize();
    try {
      const produced = await publish(dest);
      try {
        await checkBinding(parent);
        checkVersion(produced, await fs.lstat(anchored(dest), big), target);
      } catch {
        throw new FileError(`The published file changed. Inspect ${target}.`);
      }
      return { name, path: target, deletionIdentity: deletionIdentity(produced) };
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
    name: string; path: string; deletionIdentity?: string; warning?: string;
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
          return await publishCopy(files, dest, name, stemSuffix, authorize, async (entry) => {
            await renames.link(entry);
            return file.stat(big);
          });
        } finally {
          renames.close();
        }
      };
      // Linux O_TMPFILE stages on the destination mount without a name that
      // cleanup could accidentally remove after another process replaces it.
      const temporary = await openUnnamed(dest);
      if (!temporary) {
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
