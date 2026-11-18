import * as fs from "node:fs/promises";
import type { Dir } from "node:fs";
import path from "node:path";
import type { CollectionFilterSettings, CollectionMetadata } from "../shared/collections.js";
import type { FileEntry } from "../shared/types.js";
import { classify, errorMessage, FileError, FileSystem, mapLimit } from "./filesystem.js";

type FolderRequest = {
  type: "folder";
  path: string;
  kind: CollectionFilterSettings["kind"];
  modifiedSince?: number;
  now: number;
};

export type SourceRequest = { type: "metadata"; path: string } | FolderRequest | { type: "next" };
export type SourceReply =
  | { type: "metadata"; metadata: CollectionMetadata }
  | { type: "page"; files: FileEntry[]; done: boolean }
  | { type: "error"; message: string };

const FOLDER_PAGE_SIZE = 128;

const files = new FileSystem(process.argv[2], process.argv[3]);
let scan: { directory: Dir; folder: string; rules: FolderRequest } | undefined;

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

async function handle(request: SourceRequest): Promise<SourceReply> {
  if (request.type === "metadata") return { type: "metadata", metadata: await metadata(request.path) };
  if (request.type === "folder") {
    const folder = await files.resolve(request.path);
    await fs.access(folder, fs.constants.R_OK | fs.constants.X_OK);
    scan = { directory: await fs.opendir(folder, { bufferSize: FOLDER_PAGE_SIZE }), folder, rules: request };
  }
  if (!scan) throw new FileError("The folder scan has ended.");
  const { directory, folder, rules } = scan;
  const sources: string[] = [];
  let done = false;
  for (let index = 0; index < FOLDER_PAGE_SIZE; index++) {
    const child = await directory.read();
    if (!child) {
      await directory.close();
      scan = undefined;
      done = true;
      break;
    }
    if ((child.isFile() || child.isSymbolicLink()) &&
        (!rules.kind || classify(child.name, false).kind === rules.kind)) {
      sources.push(path.join(folder, child.name));
    }
  }
  const entries = await mapLimit(sources, 16, async (source) => {
    const result = await metadata(source);
    if (result.status !== "available") return null;
    if (rules.modifiedSince !== undefined) {
      const modified = Date.parse(result.file.modified);
      if (modified < rules.modifiedSince || modified > rules.now) return null;
    }
    return result.file;
  });
  return { type: "page", done, files: entries.filter((entry) => entry !== null) };
}

process.on("message", async (message) => {
  if (!message || typeof message !== "object" || !("type" in message)) return;
  let result: SourceReply;
  try {
    result = await handle(message as SourceRequest);
  } catch (error) {
    result = { type: "error", message: errorMessage(error) };
  }
  if (process.connected) process.send?.(result);
});
