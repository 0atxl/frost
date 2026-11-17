import * as fs from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import path from "node:path";
import type { ServerResponse } from "node:http";
import {
  FileError,
  FileSystem,
  classify,
  errorMessage,
  readMounts,
} from "./filesystem.js";
import type { AppLock } from "./auth.js";
import type {
  UsageCursor,
  UsageEvent,
  UsageFolder,
  UsageItem,
} from "../shared/space-usage.js";

const PAGE_SIZE = 4096;
const MAX_FOLDERS = 32768;
const MAX_LINKS = 65536;
const MAX_DETAIL_ITEMS = 16384;
const MAX_DETAIL_PER_FOLDER = 256;
const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const systemPath = /^\/(?:dev|sys|proc)(?:\/|$)/;
type Total = Pick<UsageFolder, "size" | "skipped" | "linkLimit">;
const compare = (
  a: Pick<UsageItem, "size" | "name">,
  b: Pick<UsageItem, "size" | "name">,
) => b.size - a.size || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// Keep a sorted window even for a directory with millions of immediate files.
class Page {
  items: UsageItem[] = [];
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
      items: this.items,
      start,
      count: this.count,
    };
  }
}

function mountId(fd: number) {
  return fs.readFile(`/proc/self/fdinfo/${fd}`, "utf8").then((info) => {
    const id = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
    if (!id) throw new FileError("Could not identify this mount.");
    return id;
  });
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
    const mounts = new Set((await readMounts(true)).map((entry) => entry.path));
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
      if ((await fs.lstat(prefix)).isSymbolicLink())
        throw new FileError("Symbolic links cannot be scanned.");
    }
    signal.throwIfAborted();
    const page = new Page(cursor);
    let scanned = 0,
      lastUpdate = 0;
    const walk = async (
      location: string,
      source: string,
      collect: boolean,
    ): Promise<Total> => {
      signal.throwIfAborted();
      const handle = await fs.open(source, directoryFlags);
      try {
        const fdPath = `/proc/self/fd/${handle.fd}`;
        if ((await fs.readlink(fdPath)) !== location)
          throw new FileError("This folder moved during the scan.");
        const id = await mountId(handle.fd);
        this.mount ??= id;
        if (id !== this.mount)
          throw new FileError("The mount changed during the scan.");
        this.device ??= (await handle.stat({ bigint: true })).dev;
        await fs.access(fdPath, constants.R_OK | constants.X_OK);
        signal.throwIfAborted();
        const cached = collect && this.details.get(location);
        if (cached) {
          for (const item of cached.items) page.add(item);
          return {
            size: cached.size,
            skipped: cached.skipped,
            linkLimit: cached.linkLimit,
          };
        }
        const total: Total = { size: 0, skipped: 0 };
        let detail: UsageItem[] | null = [];
        const record = (
          name: string,
          directory: boolean,
          size: number,
          flags?: Pick<UsageItem, "excluded" | "isSymlink">,
        ) => {
          if (detail && detail.length >= MAX_DETAIL_PER_FOLDER) detail = null;
          if (!collect && !detail) return;
          const item = {
            name,
            kind: classify(name, directory).kind,
            size,
            ...flags,
          };
          if (collect) page.add(item);
          detail?.push(item);
        };
        const directory = await fs.opendir(fdPath);
        try {
          for await (const child of directory) {
            signal.throwIfAborted();
            scanned++;
            if (Date.now() - lastUpdate >= 200) {
              progress(scanned);
              lastUpdate = Date.now();
            }
            const childPath = path.join(location, child.name);
            if (childPath === this.files.dataDir) continue;
            try {
              this.files.expand(childPath);
              if (mounts.has(childPath) || systemPath.test(childPath)) {
                record(child.name, child.isDirectory(), 0, { excluded: true });
                continue;
              }
              // All child lookups are relative to the pinned parent, including
              // directory opens. A replacement link can never redirect descent.
              const source = path.join(fdPath, child.name);
              const stat = await fs.lstat(source, { bigint: true });
              signal.throwIfAborted();
              if (stat.dev !== this.device) {
                record(child.name, stat.isDirectory(), 0, { excluded: true });
                continue;
              }
              let size: number;
              if (stat.isDirectory()) {
                let childTotal =
                  this.totals.get(childPath) ?? this.details.get(childPath);
                if (!childTotal) {
                  childTotal = await walk(childPath, source, false);
                  if (this.totals.size >= MAX_FOLDERS)
                    this.totals.delete(this.totals.keys().next().value!);
                  this.totals.set(childPath, childTotal);
                }
                total.skipped += childTotal.skipped;
                if (childTotal.linkLimit) total.linkLimit = true;
                size = childTotal.size;
              } else {
                if (stat.isFile()) await fs.access(source, constants.R_OK);
                signal.throwIfAborted();
                size = this.allocated(stat, childPath, total);
              }
              total.size += size;
              record(
                child.name,
                stat.isDirectory(),
                size,
                stat.isSymbolicLink() ? { isSymlink: true } : undefined,
              );
            } catch {
              signal.throwIfAborted();
              total.skipped++;
            }
          }
        } catch {
          signal.throwIfAborted();
          // Keep entries already counted if the directory changes during readdir.
          total.skipped++;
        }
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
        await handle.close();
      }
    };
    const total = await walk(folder, folder, true);
    signal.throwIfAborted();
    progress(scanned);
    return page.finish(folder, total);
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
    const close = () => {
      if (controller.signal.aborted) return;
      controller.abort();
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
    const send = (event: UsageEvent) => res.write(JSON.stringify(event) + "\n");
    send({ type: "progress", scanned: 0 });
    try {
      await previous?.done;
      signal.throwIfAborted();
      // A disconnected share can keep one filesystem call pending after cancel.
      // Keep a thread available for the rest of Frost until that call returns.
      if (this.walks >= 3)
        throw new FileError(
          "Other folders are still being scanned. Try again shortly.",
          429,
        );
      this.walks++;
      const result = await session.scan
        .folder(folder, page, signal, (scanned) => {
          if (!res.writableNeedDrain && !signal.aborted)
            send({ type: "progress", scanned });
        })
        .finally(() => {
          this.walks--;
        });
      signal.throwIfAborted();
      if (!this.lock.get(cookie)) return;
      if (start === true) session.ready = true;
      send({ type: "folder", folder: result });
      if (start !== true) res.end();
    } catch (error) {
      if (!signal.aborted) {
        send({ type: "error", error: errorMessage(error) });
        res.end();
      }
    } finally {
      finish();
      if (session.active?.done === done) session.active = undefined;
    }
  }
}
