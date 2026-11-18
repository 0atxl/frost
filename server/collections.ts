import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COLLECTION_FILTER_KINDS, MAX_COLLECTION_LABEL_LENGTH, type CollectionAddResult, type CollectionCatalog,
  type CollectionDetail, type CollectionEvent, type CollectionFilterEvent, type CollectionFilterSettings,
  type CollectionMatch, type CollectionMetadata, type SavedCollectionFilter,
} from "../shared/collections.js";
import type { SourceRequest, SourceReply } from "./collection-source.js";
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

interface StoredCatalog {
  version: 3;
  collections: StoredCollection[];
  labels: Record<string, string[]>;
  filters: SavedCollectionFilter[];
}

function isStoredPath(source: unknown): source is string {
  return typeof source === "string" && path.isAbsolute(source) && !source.includes("\0");
}

function isStoredCollection(input: unknown): input is StoredCollection {
  if (!input || typeof input !== "object") return false;
  const record = input as Partial<StoredCollection>;
  return typeof record.id === "string" && typeof record.name === "string" &&
    Array.isArray(record.paths) && record.paths.every(isStoredPath);
}

function isLabelName(name: unknown): name is string {
  return typeof name === "string" && !!name && name === name.trim() &&
    name.length <= MAX_COLLECTION_LABEL_LENGTH && !/[\x00-\x1f\x7f]/.test(name);
}

function isStoredLabels(value: unknown): value is StoredCatalog["labels"] {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([source, names]) =>
      isStoredPath(source) && Array.isArray(names) && names.every(isLabelName));
}

function isFilterKind(value: unknown): value is CollectionFilterSettings["kind"] {
  return value === undefined || (typeof value === "string" && Object.hasOwn(COLLECTION_FILTER_KINDS, value));
}

function isFilterDays(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 1);
}

function isStoredFilter(input: unknown): input is SavedCollectionFilter {
  if (!input || typeof input !== "object") return false;
  const filter = input as Partial<SavedCollectionFilter>;
  return typeof filter.id === "string" && typeof filter.name === "string" &&
    Array.isArray(filter.folders) && !!filter.folders.length && filter.folders.every(isStoredPath) &&
    isFilterKind(filter.kind) && isFilterDays(filter.modifiedWithinDays) &&
    (filter.label === undefined || isLabelName(filter.label));
}

function summarize({ id, name, paths }: StoredCollection) {
  return { id, name, count: paths.length };
}

function find(collections: StoredCollection[], id: string) {
  const collection = collections.find((item) => item.id === id);
  if (!collection) throw new FileError("This collection no longer exists.", 404);
  return collection;
}

function findFilter(filters: SavedCollectionFilter[], id: string) {
  const filter = filters.find((item) => item.id === id);
  if (!filter) throw new FileError("This saved filter no longer exists.", 404);
  return filter;
}

export class Collections {
  private readonly catalog: string;
  private writes: Promise<unknown> = Promise.resolve();
  private sourceWorkers = 0;

  constructor(private readonly files: FileSystem) {
    this.catalog = path.join(files.dataDir, "collections.json");
  }

  private async read(): Promise<StoredCatalog> {
    let raw: string;
    try {
      raw = await fs.readFile(this.catalog, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { version: 3, collections: [], labels: {}, filters: [] };
      throw error;
    }
    try {
      const data = JSON.parse(raw);
      if (Array.isArray(data?.collections) && data.collections.every(isStoredCollection)) {
        const collections = data.collections;
        if (data.version === 1) return { version: 3, collections, labels: {}, filters: [] };
        if (isStoredLabels(data.labels)) {
          const labels = data.labels;
          if (data.version === 2) return { version: 3, collections, labels, filters: [] };
          if (data.version === 3 && Array.isArray(data.filters) && data.filters.every(isStoredFilter))
            return { version: 3, collections, labels, filters: data.filters };
        }
      }
    } catch {
      // Preserve an unreadable catalog so it can be recovered.
    }
    throw new FileError("Frost could not read the saved collections.", 500);
  }

  private change<T>(authorize: () => void, update: (catalog: StoredCatalog) => T) {
    const write = this.writes.then(async () => {
      authorize();
      const catalog = await this.read();
      const result = update(catalog);
      const temporary = `${this.catalog}.${randomUUID()}.tmp`;
      const handle = await fs.open(temporary, "wx", 0o600);
      try {
        try {
          await handle.writeFile(JSON.stringify(catalog));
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
    return (await this.read()).collections.map(summarize);
  }

  async listCatalog(): Promise<CollectionCatalog> {
    const { collections, filters, labels } = await this.read();
    return {
      items: collections.map(summarize),
      filters,
      labels: [...new Set(Object.values(labels).flat())].sort((a, b) => a.localeCompare(b)),
    };
  }

  async detail(id: string): Promise<CollectionDetail> {
    const { collections, labels } = await this.read();
    const collection = find(collections, id);
    return {
      ...summarize(collection),
      references: collection.paths.map((source) => ({
        path: source,
        name: path.basename(source),
        labels: labels[source] ?? [],
        status: "pending",
      })),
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
      async request(message: SourceRequest, signal: AbortSignal): Promise<SourceReply | undefined> {
        signal.throwIfAborted();
        const deadline = AbortSignal.timeout(SOURCE_TIMEOUT_MS);
        const reply = once(child, "message", {
          signal: AbortSignal.any([signal, stopped.signal, deadline]),
        });
        child.send(message, (error) => { if (error) stop(); });
        try {
          const [result] = await reply;
          return result;
        } catch (error) {
          if (signal.aborted || !deadline.aborted) throw error;
          stop();
          return undefined;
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
                const reply = await worker.request({ type: "metadata", path: source }, signal);
                if (reply?.type === "metadata") metadata = reply.metadata;
                if (!reply) {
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

  async filterDetail(id: string) {
    const { filters, labels } = await this.read();
    return { filter: findFilter(filters, id), labels };
  }

  async loadFilter(
    { filter, labels }: { filter: SavedCollectionFilter; labels: StoredCatalog["labels"] },
    signal: AbortSignal,
    send: (event: CollectionFilterEvent) => Promise<void>,
  ) {
    const now = Date.now();
    const modifiedSince = filter.modifiedWithinDays === undefined ? undefined : now - filter.modifiedWithinDays * 86_400_000;
    const label = filter.label?.toLowerCase();
    const seen = new Set<string>();

    await mapLimit(filter.folders, SOURCE_WORKERS_PER_VIEW, async (source) => {
      let worker: ReturnType<Collections["startSourceWorker"]>;
      try {
        worker = this.startSourceWorker();
        if (!worker) throw new FileError("Too many sources are busy. Refresh to retry.");
        let request: SourceRequest = { type: "folder", path: source, kind: filter.kind, modifiedSince, now };
        while (!signal.aborted) {
          const reply = await worker.request(request, signal);
          if (!reply) throw new FileError("This folder did not respond. Refresh to retry.");
          if (reply.type === "error") throw new FileError(reply.message);
          if (reply.type !== "page") throw new FileError("Frost could not scan this folder.");

          const entries: CollectionMatch[] = [];
          for (const file of reply.files) {
            const fileLabels = labels[file.path] ?? [];
            if (seen.has(file.path) || (label && !fileLabels.some((name) => name.toLowerCase() === label))) continue;
            seen.add(file.path);
            entries.push({ path: file.path, name: file.name, labels: fileLabels, status: "available", file });
          }
          if (entries.length && !signal.aborted) await send({ type: "matches", entries });
          if (reply.done) return;
          request = { type: "next" };
        }
      } catch (error) {
        if (!signal.aborted) await send({ type: "folder-error", folder: { path: source, message: errorMessage(error) } });
      } finally {
        worker?.stop();
      }
    }, signal);
  }

  saveFilter(id: string | undefined, input: Record<string, unknown>, authorize: () => void) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name))
      throw new FileError("Enter a filter name of 1 to 100 characters.");
    if (!Array.isArray(input.folders) || !input.folders.length ||
        input.folders.some((source) => typeof source !== "string" || !source.trim()))
      throw new FileError("Choose at least one folder.");
    const folders = [...new Set(input.folders.map((source: string) => this.files.expand(source)))];
    const { kind, modifiedWithinDays, label } = input;
    if (!isFilterKind(kind)) throw new FileError("Choose a file kind.");
    if (!isFilterDays(modifiedWithinDays)) throw new FileError("Enter a positive whole number of days.");
    if (label !== undefined && !isLabelName(label)) throw new FileError("Choose an existing label.");

    return this.change(authorize, ({ filters, labels }) => {
      const previous = id === undefined ? undefined : findFilter(filters, id);
      if (filters.some((item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase()))
        throw new FileError("A saved filter with that name already exists.", 409);
      const labelKey = label?.toLowerCase();
      if (labelKey && previous?.label?.toLowerCase() !== labelKey &&
          !Object.values(labels).some((names) => names.some((value) => value.toLowerCase() === labelKey)))
        throw new FileError("Choose an existing label.");
      const filter = { id: id ?? randomUUID(), name, folders, kind, modifiedWithinDays, label };
      if (previous) filters[filters.indexOf(previous)] = filter;
      else filters.push(filter);
      return filter;
    });
  }

  deleteFilter(id: string, authorize: () => void) {
    return this.change(authorize, ({ filters }) => {
      filters.splice(filters.indexOf(findFilter(filters, id)), 1);
      return { ok: true };
    });
  }

  create(input: string, authorize: () => void) {
    const name = input.trim();
    if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name))
      throw new FileError("Enter a collection name of 1 to 100 characters.");
    return this.change(authorize, ({ collections }) => {
      if (collections.some((item) => item.name.toLowerCase() === name.toLowerCase()))
        throw new FileError("A collection with that name already exists.", 409);
      const collection = { id: randomUUID(), name, paths: [] };
      collections.push(collection);
      return summarize(collection);
    });
  }

  async add(id: string, inputs: string[], authorize: () => void): Promise<CollectionAddResult> {
    authorize();
    find((await this.read()).collections, id);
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
    return this.change(authorize, ({ collections }) => {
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
    return this.change(authorize, ({ collections }) => {
      const collection = find(collections, id);
      collection.paths = collection.paths.filter((saved) => saved !== source);
      return { ok: true };
    });
  }

  delete(id: string, authorize: () => void) {
    return this.change(authorize, ({ collections }) => {
      const collection = find(collections, id);
      collections.splice(collections.indexOf(collection), 1);
      return { ok: true };
    });
  }

  setLabel(id: string, source: string, input: string, present: boolean, authorize: () => void) {
    const name = input.trim();
    if (!isLabelName(name))
      throw new FileError(`Enter a label of 1 to ${MAX_COLLECTION_LABEL_LENGTH} characters.`);
    const key = name.toLowerCase();
    return this.change(authorize, ({ collections, labels }) => {
      const collection = find(collections, id);
      if (!collection.paths.includes(source))
        throw new FileError("This file reference is no longer in the collection.", 404);
      const current = labels[source] ?? [];
      if (present) {
        if (current.some((label) => label.toLowerCase() === key)) return { labels: current };
        const existing = Object.values(labels).flat().find((label) => label.toLowerCase() === key);
        const updated = [...current, existing ?? name];
        labels[source] = updated;
        return { labels: updated };
      }
      const updated = current.filter((label) => label.toLowerCase() !== key);
      if (updated.length) labels[source] = updated;
      else delete labels[source];
      return { labels: updated };
    });
  }
}
