import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CollectionAddResult, CollectionDetail, CollectionEvent, CollectionMetadata } from "../shared/collections.js";
import { FileError, type FileSystem, errorMessage, isRemoteFileSystem, mapLimit, readMounts, within } from "./filesystem.js";

const SOURCE_WORKERS_PER_VIEW = 3;
const MAX_SOURCE_WORKERS = 12;
const SOURCE_TIMEOUT_MS = 5000;
const sourceWorker = fileURLToPath(new URL(
  import.meta.url.endsWith(".ts") ? "./collection-source.ts" : "./collection-source.js",
  import.meta.url,
));

interface StoredCollection {
  id: string;
  name: string;
  paths: string[];
}

function isStoredCollection(input: unknown): input is StoredCollection {
  if (!input || typeof input !== "object") return false;
  const record = input as Partial<StoredCollection>;
  return typeof record.id === "string" && typeof record.name === "string" &&
    Array.isArray(record.paths) && record.paths.every((source) =>
      typeof source === "string" && path.isAbsolute(source) && !source.includes("\0"));
}

function summarize({ id, name, paths }: StoredCollection) {
  return { id, name, count: paths.length };
}

function find(collections: StoredCollection[], id: string) {
  const collection = collections.find((item) => item.id === id);
  if (!collection) throw new FileError("This collection no longer exists.", 404);
  return collection;
}

export class Collections {
  private readonly catalog: string;
  private writes: Promise<unknown> = Promise.resolve();
  private sourceWorkers = 0;

  constructor(private readonly files: FileSystem) {
    this.catalog = path.join(files.dataDir, "collections.json");
  }

  private async read(): Promise<StoredCollection[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.catalog, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const data = JSON.parse(raw);
      if (data?.version === 1 && Array.isArray(data.collections) &&
          data.collections.every(isStoredCollection)) return data.collections;
    } catch {
      // Preserve an unreadable catalog so it can be recovered.
    }
    throw new FileError("Frost could not read the saved collections.", 500);
  }

  private change<T>(authorize: () => void, update: (collections: StoredCollection[]) => T) {
    const write = this.writes.then(async () => {
      authorize();
      const collections = await this.read();
      const result = update(collections);
      const temporary = `${this.catalog}.${randomUUID()}.tmp`;
      const handle = await fs.open(temporary, "wx", 0o600);
      try {
        try {
          await handle.writeFile(JSON.stringify({ version: 1, collections }));
          await handle.sync();
        } finally {
          await handle.close();
        }
        authorize();
        await fs.rename(temporary, this.catalog);
      } finally {
        await fs.unlink(temporary).catch(() => {});
      }
      return result;
    });
    this.writes = write.catch(() => {});
    return write;
  }

  private async checkSource(source: string) {
    const resolved = await this.files.regularFile(source);
    await fs.access(resolved, fs.constants.R_OK);
  }

  async list() {
    return (await this.read()).map(summarize);
  }

  async detail(id: string): Promise<CollectionDetail> {
    const collection = find(await this.read(), id);
    return {
      ...summarize(collection),
      references: collection.paths.map((source) => ({ path: source, name: path.basename(source), status: "pending" })),
    };
  }

  private startSourceWorker() {
    if (this.sourceWorkers >= MAX_SOURCE_WORKERS) return;
    // A blocked filesystem call in a child cannot consume the catalog's I/O threads.
    const child = fork(sourceWorker, [this.files.root, this.files.dataDir], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const stopped = new AbortController();
    const stop = () => {
      if (stopped.signal.aborted) return;
      stopped.abort();
      child.kill("SIGKILL");
    };
    this.sourceWorkers++;
    child.on("error", stop);
    child.once("disconnect", stop);
    child.once("close", () => {
      stopped.abort();
      this.sourceWorkers--;
    });
    return {
      stop,
      async lookup(source: string, signal: AbortSignal): Promise<CollectionMetadata> {
        const deadline = AbortSignal.timeout(SOURCE_TIMEOUT_MS);
        const reply = once(child, "message", {
          signal: AbortSignal.any([signal, stopped.signal, deadline]),
        });
        child.send(source, (error) => { if (error) stop(); });
        try {
          const [metadata] = await reply;
          return metadata;
        } catch (error) {
          if (signal.aborted || !deadline.aborted) throw error;
          stop();
          return { status: "unchecked" };
        }
      },
    };
  }

  async loadMetadata(
    detail: CollectionDetail,
    signal: AbortSignal,
    send: (event: CollectionEvent) => Promise<void>,
  ) {
    // Check local sources first and stop probing a remote mount after its first timeout.
    const mounts = await readMounts().catch(() => []);
    const local: { source: string; remoteMount?: string }[] = [];
    const remote: typeof local = [];
    for (const { path: source } of detail.references) {
      const mount = mounts.find((item) => within(item.path, source));
      if (mount && isRemoteFileSystem(mount.fileSystem)) remote.push({ source, remoteMount: mount.path });
      else local.push({ source });
    }
    const pending = [...local, ...remote];
    const stalledMounts = new Set<string>();
    let next = 0;
    const workers = Array.from({ length: Math.min(SOURCE_WORKERS_PER_VIEW, pending.length) }, async () => {
      let worker: ReturnType<Collections["startSourceWorker"]>;
      try {
        while (!signal.aborted && next < pending.length) {
          const { source, remoteMount } = pending[next++];
          let metadata: CollectionMetadata = { status: "unchecked" };
          if (remoteMount === undefined || !stalledMounts.has(remoteMount)) {
            try {
              worker ??= this.startSourceWorker();
              if (worker) {
                metadata = await worker.lookup(source, signal);
                if (metadata.status === "unchecked") {
                  worker = undefined;
                  if (remoteMount !== undefined) stalledMounts.add(remoteMount);
                }
              }
            } catch {
              worker?.stop();
              worker = undefined;
            }
          }
          if (!signal.aborted) await send({ type: "metadata", path: source, metadata });
        }
      } finally {
        worker?.stop();
      }
    });
    const results = await Promise.allSettled(workers);
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }

  create(input: string, authorize: () => void) {
    const name = input.trim();
    if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name))
      throw new FileError("Enter a collection name of 1 to 100 characters.");
    return this.change(authorize, (collections) => {
      if (collections.some((item) => item.name.toLowerCase() === name.toLowerCase()))
        throw new FileError("A collection with that name already exists.", 409);
      const collection = { id: randomUUID(), name, paths: [] };
      collections.push(collection);
      return summarize(collection);
    });
  }

  async add(id: string, inputs: string[], authorize: () => void): Promise<CollectionAddResult> {
    authorize();
    find(await this.read(), id);
    type Checked = { source: string } | { error: CollectionAddResult["errors"][number] };
    const checked = await mapLimit(inputs, 8, async (input): Promise<Checked> => {
      try {
        authorize();
        const source = this.files.expand(input);
        await this.checkSource(source);
        return { source };
      } catch (error) {
        return { error: { path: input, message: errorMessage(error) } };
      }
    });
    return this.change(authorize, (collections) => {
      const collection = find(collections, id);
      const members = new Set(collection.paths);
      const errors: CollectionAddResult["errors"] = [];
      for (const item of checked) {
        if ("error" in item) errors.push(item.error);
        else members.add(item.source);
      }
      const added = members.size - collection.paths.length;
      collection.paths = [...members];
      return { added, errors };
    });
  }

  remove(id: string, source: string, authorize: () => void) {
    return this.change(authorize, (collections) => {
      const collection = find(collections, id);
      collection.paths = collection.paths.filter((saved) => saved !== source);
      return { ok: true };
    });
  }

  delete(id: string, authorize: () => void) {
    return this.change(authorize, (collections) => {
      const collection = find(collections, id);
      collections.splice(collections.indexOf(collection), 1);
      return { ok: true };
    });
  }
}
