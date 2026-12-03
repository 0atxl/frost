import * as fs from "node:fs/promises";
import type { Dir } from "node:fs";
import path from "node:path";
import type { CollectionFilterSettings, CollectionMetadata } from "../shared/collections.js";
import type { FileEntry } from "../shared/types.js";
import { classify, errorMessage, FileError, FileSystem, mapLimit, mountId, readMounts } from "./filesystem.js";

type FolderRequest = {
  type: "folder";
  path: string;
  includeSubfolders?: boolean;
  rootMount?: string;
  kind: CollectionFilterSettings["kind"];
  modifiedSince?: number;
  now: number;
};

export type SourceRequest = { type: "metadata"; path: string } | FolderRequest | { type: "next" };
export type SourceBatch = { files: FileEntry[]; subfolders: string[]; mount?: string; skipped?: number };
export type SourceReply =
  | { type: "metadata"; metadata: CollectionMetadata }
  | ({ type: "page"; done: boolean } & SourceBatch)
  | { type: "error"; message: string };
export type SourceMessage = SourceReply | ({ type: "progress" } & SourceBatch);

const FOLDER_PAGE_SIZE = 128;

const files = new FileSystem(process.argv[2], process.argv[3]);
const systemPath = /^\/(?:proc|sys|dev)(?:\/|$)/;
type FolderScan = { directory: Dir; folder: string; rules: FolderRequest; mounts?: Set<string>; mount?: string };
let scan: FolderScan | undefined;

async function metadata(source: string): Promise<CollectionMetadata> {
  try {
    const resolved = await files.regularFile(source);
    await fs.access(resolved, fs.constants.R_OK);
    const file = await files.entry(source);
    if (!file.accessible || file.kind === "folder") return { status: "inaccessible" };
    file.writable = false;
    delete file.deletionIdentity;
    return { status: "available", file };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { status: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "inaccessible" };
  }
}

async function openFolder(rules: FolderRequest): Promise<FolderScan | undefined> {
  if (!rules.includeSubfolders) {
    const folder = await files.resolve(rules.path);
    await fs.access(folder, fs.constants.R_OK | fs.constants.X_OK);
    return { directory: await fs.opendir(folder, { bufferSize: FOLDER_PAGE_SIZE }), folder, rules };
  }
  const folder = files.expand(rules.path);
  if (systemPath.test(folder)) throw new FileError("System interfaces cannot be scanned.");
  const mounts = new Set((await readMounts()).map((entry) => entry.path));
  if (rules.rootMount && mounts.has(folder)) return;
  // Read through the checked descriptor. A queued directory can be replaced by
  // a link or a bind mount between listing its parent and opening it.
  const handle = await fs.open(folder, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const anchor = `/proc/self/fd/${handle.fd}`;
    if (await fs.readlink(anchor) !== folder) throw new FileError("The folder moved or its path contains a symbolic link.");
    const mount = await mountId(handle.fd);
    if (rules.rootMount && mount !== rules.rootMount) throw new FileError("The mount changed during the scan.");
    await fs.access(anchor, fs.constants.R_OK | fs.constants.X_OK);
    return { directory: await fs.opendir(anchor, { bufferSize: FOLDER_PAGE_SIZE }), folder, rules, mounts, mount };
  } finally {
    await handle.close();
  }
}

type Candidate = { path: string; link: boolean; match?: FileEntry; skipped?: boolean };

async function readPage({ directory, folder, rules, mounts }: FolderScan, candidates: Candidate[], subfolders: string[]) {
  let done = false;
  for (let index = 0; index < FOLDER_PAGE_SIZE; index++) {
    const child = await directory.read();
    if (!child) {
      await directory.close();
      scan = undefined;
      done = true;
      break;
    }
    const location = path.join(folder, child.name);
    if (mounts && (mounts.has(location) || location === files.dataDir || systemPath.test(location))) continue;
    if (rules.includeSubfolders && child.isDirectory()) {
      subfolders.push(location);
    } else if ((child.isFile() || child.isSymbolicLink()) &&
        (!rules.kind || classify(child.name, false).kind === rules.kind)) {
      candidates.push({ path: location, link: child.isSymbolicLink() });
    }
  }
  await mapLimit(candidates, 16, async (candidate) => {
    const result = await metadata(candidate.path);
    if (result.status !== "available") {
      // A link to a directory is intentionally outside the filter's file results.
      const directoryLink = candidate.link && await files.resolve(candidate.path)
        .then((file) => fs.stat(file)).then((stat) => stat.isDirectory()).catch(() => false);
      candidate.skipped = !directoryLink;
      return;
    }
    if (rules.modifiedSince !== undefined) {
      const modified = Date.parse(result.file.modified);
      if (modified < rules.modifiedSince || modified > rules.now) return;
    }
    candidate.match = result.file;
  });
  return done;
}

async function handle(request: SourceRequest): Promise<SourceReply> {
  if (request.type === "metadata") return { type: "metadata", metadata: await metadata(request.path) };
  if (request.type === "folder") {
    scan = await openFolder(request);
    if (!scan) return { type: "page", done: true, files: [], subfolders: [] };
  }
  if (!scan) throw new FileError("The folder scan has ended.");
  const { mount } = scan;
  const candidates: Candidate[] = [];
  const subfolders: string[] = [];
  function takeBatch(): SourceBatch {
    const files: FileEntry[] = [];
    let skipped = 0;
    for (const candidate of candidates) {
      if (candidate.skipped) { skipped++; candidate.skipped = false; }
      if (candidate.match) {
        files.push(candidate.match);
        candidate.match = undefined;
      }
    }
    return { files, subfolders: subfolders.splice(0), mount, skipped };
  }
  // A slow lookup in this page must not strand completed matches in a worker
  // that the parent is about to stop. Fast pages still use a single IPC reply.
  const flush = () => {
    const batch = takeBatch();
    if (process.connected && (batch.files.length || batch.subfolders.length || batch.skipped))
      process.send?.({ type: "progress", ...batch } satisfies SourceMessage);
  };
  const timer = setInterval(flush, 100);
  try {
    const done = await readPage(scan, candidates, subfolders);
    return { type: "page", done, ...takeBatch() };
  } catch (error) {
    flush();
    throw error;
  } finally {
    clearInterval(timer);
  }
}

process.on("message", async (message) => {
  if (!message || typeof message !== "object" || !("type" in message)) return;
  let result: SourceReply;
  try {
    result = await handle(message as SourceRequest);
  } catch (error) {
    await scan?.directory.close().catch(() => {});
    scan = undefined;
    result = { type: "error", message: errorMessage(error) };
  }
  if (process.connected) process.send?.(result);
});
