import * as fs from "node:fs/promises";
import { constants, type BigIntStats, type Dirent } from "node:fs";
import path from "node:path";
import type { ServerResponse } from "node:http";
import {
  FileError,
  FileSystem,
  classify,
  deletionIdentity,
  errorMessage,
  mountId,
  readMounts,
  within,
} from "./filesystem.js";
import type { AppLock } from "./auth.js";
import type {
  UsageCursor,
  UsageEvent,
  UsageFolder,
  UsageItem,
  UsageOverview,
  UsageType,
} from "../shared/space-usage.js";

const PAGE_SIZE = 4096;
const MAP_ITEMS = 60;
const LARGEST_FILES = 500;
const MAX_FOLDERS = 32768;
const MAX_LINKS = 65536;
const MAX_DETAIL_ITEMS = 16384;
const MAX_DETAIL_PER_FOLDER = 256;
const METADATA_BATCH_SIZE = 3;
const UPDATE_INTERVAL = 200;
const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const systemPath = /^\/(?:dev|sys|proc)(?:\/|$)/;
type Total = Pick<UsageFolder, "size" | "skipped" | "linkLimit">;
type ChildMetadata =
  | { state: "ignored" }
  | { state: "excluded"; directory: boolean }
  | { state: "ready"; stat: BigIntStats };
const compare = (
  a: Pick<UsageItem, "size" | "name">,
  b: Pick<UsageItem, "size" | "name">,
) => b.size - a.size || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// Share three I/O slots across scans, leaving one default libuv worker free.
// Each walk submits at most one batch, and abort removes queued work immediately.
// Running filesystem calls retain their slots until they actually return.
class ScanIO {
  private active = 0;
  private waiting = new Set<() => void>();

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        this.waiting.delete(start);
        signal?.removeEventListener("abort", abort);
        this.active++;
        resolve();
      };
      const abort = () => {
        this.waiting.delete(start);
        reject(signal!.reason);
      };
      if (this.active < METADATA_BATCH_SIZE) start();
      else {
        this.waiting.add(start);
        signal?.addEventListener("abort", abort, { once: true });
      }
    });
    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      this.active--;
      this.waiting.values().next().value?.();
    }
  }
}

const scanIO = new ScanIO();

// Keep a sorted window even for a directory with millions of immediate files.
class Page {
  items: UsageItem[] = [];
  private leaders: UsageItem[] = [];
  count = 0;
  eligible = 0;
  constructor(private cursor?: UsageCursor) {}
  private trim() {
    this.items.sort(compare);
    this.items =
      this.cursor?.direction === "before"
        ? this.items.slice(-PAGE_SIZE)
        : this.items.slice(0, PAGE_SIZE);
  }
  add(item: UsageItem) {
    this.count++;
    if (item.size > 0) {
      this.leaders.push(item);
      if (this.leaders.length >= MAP_ITEMS * 2) this.leaders = this.leaders.sort(compare).slice(0, MAP_ITEMS);
    }
    if (this.cursor) {
      const order = compare(item, this.cursor);
      if (this.cursor.direction === "before" ? order >= 0 : order <= 0) return;
    }
    this.eligible++;
    this.items.push(item);
    if (this.items.length >= PAGE_SIZE * 2) this.trim();
  }
  finish(folder: string, total: Total): UsageFolder {
    this.trim();
    const start =
      this.cursor?.direction === "before"
        ? this.eligible - this.items.length
        : this.count - this.eligible;
    return {
      path: folder,
      ...total,
      items: [...this.items],
      leaders: this.leaders.sort(compare).slice(0, MAP_ITEMS).map(item => ({ ...item })),
      start,
      count: this.count,
    };
  }
}

// Collected on the initial walk only. Reading a different list page must
// neither count files twice nor grow the ranking with the size of the tree.
class Overview {
  private largest: UsageItem[] = [];
  private types = new Map<UsageItem["kind"], UsageType>();
  private fileCount = 0;
  counted = 0;
  excluded = 0;
  branch?: string;
  capacity?: number;
  free?: number;

  private trim() {
    this.largest.sort((a, b) => compare(a, b) || a.path!.localeCompare(b.path!));
    this.largest.length = Math.min(this.largest.length, LARGEST_FILES);
  }
  add(item: UsageItem) {
    this.fileCount++;
    const entry = this.types.get(item.kind) ?? { kind: item.kind, count: 0, size: 0 };
    entry.count++;
    entry.size += item.size;
    this.types.set(item.kind, entry);
    this.largest.push(item);
    if (this.largest.length >= LARGEST_FILES * 2) this.trim();
  }
  snapshot(final: boolean): UsageOverview {
    this.trim();
    return {
      largest: this.largest.slice(0, final ? LARGEST_FILES : 30),
      types: [...this.types.values()].map(t => ({ ...t })).sort((a,b) => b.size - a.size),
      fileCount: this.fileCount, counted: this.counted, excluded: this.excluded,
      capacity: this.capacity, free: this.free, branch: final ? undefined : this.branch,
    };
  }
}

export class SpaceUsageScan {
  private totals = new Map<string, Total>();
  private details = new Map<string, UsageFolder>();
  private detailItems = 0;
  // Keep the owner as well as the inode so opening a cached folder attributes
  // its links to the same paths as the original walk.
  private links = new Map<string, string>();
  private mount?: string;
  private device?: bigint;
  constructor(
    private files: FileSystem,
    readonly root: string,
  ) {}

  clear() {
    this.totals.clear();
    this.details.clear();
    this.detailItems = 0;
    this.links.clear();
  }

  private allocated(stat: BigIntStats, location: string, total: Total) {
    if (!stat.isFile() && !stat.isSymbolicLink()) return 0;
    if (stat.nlink > 1n) {
      const key = stat.dev + ":" + stat.ino;
      const owner = this.links.get(key);
      if (owner !== undefined && owner !== location) return 0;
      if (owner === undefined) {
        if (this.links.size >= MAX_LINKS) {
          total.skipped++;
          total.linkLimit = true;
          return 0;
        }
        this.links.set(key, location);
      }
    }
    return Number(stat.blocks >= 0n ? stat.blocks * 512n : stat.size);
  }

  private remember(folder: UsageFolder) {
    if (this.details.has(folder.path)) return;
    const weight = folder.count + 1;
    while (this.detailItems + weight > MAX_DETAIL_ITEMS) {
      const oldest = this.details.values().next().value!;
      this.details.delete(oldest.path);
      this.detailItems -= oldest.count + 1;
    }
    this.details.set(folder.path, folder);
    this.detailItems += weight;
  }

  async folder(
    input: string,
    cursor: UsageCursor | undefined,
    signal: AbortSignal,
    progress: (scanned: number) => void,
    partial?: (snapshot: () => UsageFolder) => void,
  ): Promise<UsageFolder> {
    signal.throwIfAborted();
    const folder = this.files.expand(input);
    if (
      folder !== this.root &&
      !folder.startsWith(this.root === "/" ? "/" : this.root + "/")
    )
      throw new FileError("Choose a folder within this scan.");
    if (systemPath.test(folder))
      throw new FileError("System interfaces cannot be scanned.");
    const io = <T>(task: () => Promise<T>) => scanIO.run(task, signal);
    const records = await io(() => readMounts(true));
    const mounts = new Set(records.map((entry) => entry.path));
    const mountReadOnly = records.find(m => within(m.path, folder))?.ro;
    const overview = folder === this.root && !cursor ? new Overview() : undefined;
    signal.throwIfAborted();
    // Check the mount table before touching a mountpoint (including bind mounts
    // and unavailable network shares). The selected root is the sole exception.
    for (let p = folder; p !== this.root; p = path.dirname(p)) {
      if (mounts.has(p))
        throw new FileError("Open this mount separately to scan it.");
    }
    // Reject link components before opening the requested folder. The opened
    // descriptor is checked below as well, in case a component was replaced.
    let prefix = this.files.root;
    for (const component of path
      .relative(prefix, folder)
      .split(path.sep)
      .filter(Boolean)) {
      signal.throwIfAborted();
      prefix = path.join(prefix, component);
      if ((await io(() => fs.lstat(prefix))).isSymbolicLink())
        throw new FileError("Symbolic links cannot be scanned.");
    }
    signal.throwIfAborted();
    const page = new Page(cursor);
    const finish = (total: Total, final: boolean): UsageFolder => {
      const result = page.finish(folder, total);
      if (!final) result.items = result.items.slice(0, 150);
      // Reuse small directories retained by this walk. Never descend again
      // to draw a tile, or send a recursive tree to the browser.
      if (final) {
        for (const item of result.leaders ?? []) {
          if (item.kind !== "folder") continue;
          const child = this.details.get(path.join(folder, item.name));
          if (!child || child.size !== item.size) continue;
          item.breakdown = child.items.filter(i => i.size > 0).sort(compare)
            .slice(0, 6).map(({ name, size }) => ({ name, size }));
        }
      }
      if (overview) result.overview = overview.snapshot(final);
      return result;
    };
    let rootSnapshot: (() => UsageFolder) | undefined;
    let scanned = 0;
    const walk = async (
      location: string,
      source: string,
      collect: boolean,
    ): Promise<Total> => {
      signal.throwIfAborted();
      const handle = await io(() => fs.open(source, directoryFlags));
      try {
        signal.throwIfAborted();
        const fdPath = `/proc/self/fd/${handle.fd}`;
        if ((await io(() => fs.readlink(fdPath))) !== location)
          throw new FileError("This folder moved during the scan.");
        const id = await io(() => mountId(handle.fd));
        signal.throwIfAborted();
        this.mount ??= id;
        if (id !== this.mount)
          throw new FileError("The mount changed during the scan.");
        if (this.device === undefined) {
          const stat = await io(() => handle.stat({ bigint: true }));
          signal.throwIfAborted();
          this.device = stat.dev;
        }
        await io(() => fs.access(fdPath, constants.R_OK | constants.X_OK));
        if (overview && collect) {
          const volume = await io(() => fs.statfs(fdPath)).catch(() => null);
          if (volume && volume.blocks > 0) {
            overview.capacity = volume.blocks * volume.bsize;
            overview.free = volume.bavail * volume.bsize;
          }
        }
        const readOnly = mountReadOnly || !await io(() => fs.access(fdPath, constants.W_OK)).then(() => true, () => false);
        signal.throwIfAborted();
        const cached = collect && !overview && this.details.get(location);
        if (cached) {
          for (const item of cached.items) page.add(item);
          return {
            size: cached.size,
            skipped: cached.skipped,
            linkLimit: cached.linkLimit,
          };
        }
        const total: Total = { size: 0, skipped: 0 };
        const snapshot = () => finish(total, false);
        if (collect) rootSnapshot = snapshot;
        let detail: UsageItem[] | null = [];
        const record = (
          name: string,
          directory: boolean,
          size: number,
          flags?: Pick<UsageItem, "excluded" | "isSymlink" | "deletionIdentity">,
        ) => {
          if (detail && detail.length >= MAX_DETAIL_PER_FOLDER) detail = null;
          if (!collect && !detail) return;
          const item = {
            name,
            kind: classify(name, directory).kind,
            size,
            readOnly: readOnly || within(path.join(location, name), this.files.dataDir),
            ...flags,
          };
          if (collect) {
            page.add(item);
            partial?.(snapshot);
          }
          detail?.push(item);
        };
        const metadata = async (child: Dirent): Promise<ChildMetadata> => {
          signal.throwIfAborted();
          const childPath = path.join(location, child.name);
          if (childPath === this.files.dataDir) return { state: "ignored" };
          this.files.expand(childPath);
          if (mounts.has(childPath) || systemPath.test(childPath))
            return { state: "excluded", directory: child.isDirectory() };
          // Lookups stay relative to the pinned parent. Check mount boundaries
          // before lstat or access so excluded network shares are never touched.
          const source = path.join(fdPath, child.name);
          const stat = await io(() => fs.lstat(source, { bigint: true }));
          signal.throwIfAborted();
          if (stat.dev !== this.device)
            return { state: "excluded", directory: stat.isDirectory() };
          if (stat.isFile()) await io(() => fs.access(source, constants.R_OK));
          signal.throwIfAborted();
          return { state: "ready", stat };
        };
        const consume = async (batch: Dirent[]) => {
          // Settle every lookup before descending or closing the pinned parent.
          // Applying results in readdir/DFS order keeps hard-link ownership
          // independent of which parallel lookup finishes first.
          let results: PromiseSettledResult<ChildMetadata>[] = [];
          for (let index = 0; index < batch.length; index++) {
            if (!results.length) {
              results = await Promise.allSettled(
                batch.slice(index).map(metadata),
              );
              signal.throwIfAborted();
            }
            const child = batch[index];
            const result = results.shift()!;
            progress(++scanned);
            if (!collect && rootSnapshot) partial?.(rootSnapshot);
            signal.throwIfAborted();
            if (result.status === "rejected") {
              total.skipped++;
              continue;
            }
            if (result.value.state === "ignored") continue;
            if (result.value.state === "excluded") {
              if (overview) overview.excluded++;
              record(child.name, result.value.directory, 0, { excluded: true });
              continue;
            }
            const childPath = path.join(location, child.name);
            try {
              // All child lookups are relative to the pinned parent, including
              // directory opens. A replacement link can never redirect descent.
              const source = path.join(fdPath, child.name);
              const { stat } = result.value;
              let size: number;
              if (stat.isDirectory()) {
                if (overview) overview.branch = childPath;
                let childTotal = overview ? undefined :
                  this.totals.get(childPath) ?? this.details.get(childPath);
                if (!childTotal) {
                  // A subtree can take long enough for later siblings to change.
                  // Discard their prefetched metadata, including failures, before
                  // descending. Refill the remaining batch after the walk, even
                  // if it fails, so accounting uses fresh stats and access checks.
                  results.length = 0;
                  childTotal = await walk(childPath, source, false);
                  if (overview) overview.branch = location;
                  signal.throwIfAborted();
                  if (this.totals.size >= MAX_FOLDERS)
                    this.totals.delete(this.totals.keys().next().value!);
                  this.totals.set(childPath, childTotal);
                }
                total.skipped += childTotal.skipped;
                if (childTotal.linkLimit) total.linkLimit = true;
                size = childTotal.size;
              } else {
                size = this.allocated(stat, childPath, total);
                if (overview) {
                  overview.counted += size;
                  if (stat.isFile()) overview.add({
                    name: child.name, path: childPath, size, readOnly,
                    kind: classify(child.name, false).kind, deletionIdentity: deletionIdentity(stat),
                  });
                }
              }
              total.size += size;
              record(
                child.name,
                stat.isDirectory(),
                size,
                {
                  ...(stat.isSymbolicLink() ? { isSymlink: true } : {}),
                  deletionIdentity: deletionIdentity(stat),
                },
              );
            } catch {
              signal.throwIfAborted();
              total.skipped++;
            }
          }
        };
        const directory = await io(() => fs.opendir(fdPath));
        let batch: Dirent[] = [];
        try {
          while (true) {
            const child = await io(() => directory.read());
            signal.throwIfAborted();
            if (!child) break;
            batch.push(child);
            if (batch.length === METADATA_BATCH_SIZE) {
              await consume(batch);
              if (rootSnapshot) partial?.(rootSnapshot);
              batch = [];
            }
          }
        } catch {
          signal.throwIfAborted();
          // Keep entries already counted if the directory changes during readdir.
          total.skipped++;
        } finally {
          await scanIO.run(() => directory.close());
        }
        if (batch.length) await consume(batch);
        signal.throwIfAborted();
        if (detail)
          this.remember({
            path: location,
            ...total,
            items: detail,
            count: detail.length,
            start: 0,
          });
        return total;
      } finally {
        await scanIO.run(() => handle.close());
      }
    };
    const total = await walk(folder, folder, true);
    signal.throwIfAborted();
    progress(scanned);
    return finish(total, true);
  }
}

interface View {
  cookie: string;
  scan: SpaceUsageScan;
  controller: AbortController;
  ready: boolean;
  active?: { stop: () => void; done: Promise<void> };
}

export class SpaceUsage {
  private views = new Map<string, View>();
  private walks = 0;

  constructor(
    private files: FileSystem,
    private lock: AppLock,
  ) {}

  async stream(
    res: ServerResponse,
    cookie: string,
    input: Record<string, unknown>,
  ) {
    if (res.destroyed) return;
    const { id, path: folder, start, cursor } = input;
    if (
      typeof id !== "string" ||
      !/^[a-f0-9-]{36}$/.test(id) ||
      typeof folder !== "string"
    )
      throw new FileError("Invalid space usage request.");
    let page: UsageCursor | undefined;
    if (cursor != null) {
      const c = cursor as UsageCursor;
      if (
        typeof c.name !== "string" ||
        !Number.isFinite(c.size) ||
        (c.direction !== "before" && c.direction !== "after")
      )
        throw new FileError("Invalid space usage page.");
      page = c;
    }
    if (!this.lock.get(cookie)) throw new FileError("Frost is locked.", 401);
    let view = this.views.get(id);
    if (start === true) {
      if (view || this.views.size >= 3)
        throw new FileError(
          "Close another space usage view and try again.",
          429,
        );
      view = {
        cookie,
        scan: new SpaceUsageScan(this.files, this.files.expand(folder)),
        controller: new AbortController(),
        ready: false,
      };
      this.views.set(id, view);
    } else if (!view || view.cookie !== cookie) {
      throw new FileError("This scan is closed. Open space usage again.", 404);
    } else if (!view.ready) {
      throw new FileError("The first scan is still running.", 409);
    }
    // The initial response stays connected while browsing. Closing it releases
    // the snapshot and cancels any subsequent folder request, even on tab exit.
    const session = view;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      session.controller.signal,
    ]);
    let scanned = 0;
    let sentScanned = 0;
    let pendingSnapshot: (() => UsageFolder) | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const close = () => {
      if (controller.signal.aborted) return;
      controller.abort();
      clearInterval(timer);
      pendingSnapshot = undefined;
      if (start === true) {
        session.controller.abort();
        session.scan.clear();
        this.views.delete(id);
      }
      session.controller.signal.removeEventListener("abort", close);
      this.lock.streams.delete(close);
      res.destroy();
    };
    // A fast breadcrumb click can arrive before the superseded request has
    // unwound. Serialize walks sharing totals and inode ownership.
    const previous = session.active;
    previous?.stop();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    session.active = { stop: close, done };
    if (start !== true)
      session.controller.signal.addEventListener("abort", close, {
        once: true,
      });
    this.lock.streams.set(close, cookie);
    res.once("close", close);
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    });
    const send = (event: UsageEvent) => {
      if (
        this.lock.get(cookie) &&
        !signal.aborted &&
        !res.destroyed &&
        !res.writableEnded
      )
        res.write(JSON.stringify(event) + "\n");
    };
    send({ type: "progress", scanned: 0 });
    // Keep one lazy snapshot, not a queue of serialized pages. Slow readers
    // skip intermediate updates and receive the newest page after draining.
    timer = setInterval(() => {
      if (signal.aborted || res.destroyed || res.writableNeedDrain) return;
      if (pendingSnapshot) {
        const folder = pendingSnapshot();
        pendingSnapshot = undefined;
        send({ type: "partial", scanned, folder });
      } else if (scanned !== sentScanned) {
        send({ type: "progress", scanned });
      }
      sentScanned = scanned;
    }, UPDATE_INTERVAL);
    try {
      await previous?.done;
      signal.throwIfAborted();
      // Bound concurrent walks and queued batches even when a filesystem call
      // outlives cancellation.
      if (this.walks >= 3)
        throw new FileError(
          "Other folders are still being scanned. Try again shortly.",
          429,
        );
      this.walks++;
      const result = await session.scan
        .folder(
          folder,
          page,
          signal,
          (count) => {
            scanned = count;
          },
          start === true
            ? (snapshot) => {
                pendingSnapshot = snapshot;
              }
            : undefined,
        )
        .finally(() => {
          this.walks--;
        });
      signal.throwIfAborted();
      if (!this.lock.get(cookie)) return;
      clearInterval(timer);
      pendingSnapshot = undefined;
      if (start === true) session.ready = true;
      send({ type: "progress", scanned });
      send({ type: "folder", folder: result });
      if (start !== true) res.end();
    } catch (error) {
      if (!signal.aborted) {
        send({ type: "error", error: errorMessage(error) });
        res.end();
      }
    } finally {
      clearInterval(timer);
      pendingSnapshot = undefined;
      finish();
      if (session.active?.done === done) session.active = undefined;
    }
  }
}
