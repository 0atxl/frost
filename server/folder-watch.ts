import * as fs from "node:fs/promises";
import { constants, watch, type FSWatcher } from "node:fs";
import type { ServerResponse } from "node:http";
import { FileError, FileSystem, readMounts } from "./filesystem.js";
import type { AppLock } from "./auth.js";
import type { FolderWatchEvent } from "../shared/folder-watch.js";

const MAX_WATCHES = 8;
const MAX_STARTING = 3;
const COALESCE_MS = 250;
const fallback = "Automatic refresh is unavailable. Use Refresh or refocus Frost.";
// Native notifications on these mounts may miss remote changes or block setup.
const remoteFileSystem = /^(?:fuse(?:\.|$)|nfs\d*$|cifs$|smb3?$|9p$|afs$|ceph$|glusterfs$|autofs$)/;

export class FolderWatches {
  private views = new Map<string, { cookie: string; stop: () => void }>();
  private slots = 0;
  private starting = 0;

  constructor(private files: FileSystem, private lock: AppLock) {}

  close() {
    for (const view of this.views.values()) view.stop();
  }

  async stream(res: ServerResponse, cookie: string, id: string, input: string) {
    if (res.destroyed) return;
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new FileError("Invalid folder watch.");
    const previous = this.views.get(id);
    if (previous && previous.cookie !== cookie)
      throw new FileError("This folder watch belongs to another session.", 403);
    previous?.stop();
    if (this.slots >= MAX_WATCHES || this.starting >= MAX_STARTING)
      throw new FileError(fallback, 429);

    this.slots++;
    this.starting++;
    let starting = true;
    let stopped = false;
    let watcher: FSWatcher | undefined;
    let handle: fs.FileHandle | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checking: Promise<void> | undefined;
    let dirty = false;
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const stop = (destroy = true) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      dirty = false;
      watcher?.close();
      if (this.views.get(id)?.stop === stop) this.views.delete(id);
      this.lock.streams.delete(stop);
      res.off("drain", schedule);
      res.off("close", stop);
      if (destroy) res.destroy();
      finish();
    };
    const current = () => !stopped && !res.destroyed && !!this.lock.get(cookie);
    const send = (event: FolderWatchEvent) => {
      if (current()) res.write(JSON.stringify(event) + "\n");
    };
    const unavailable = (message = fallback) => {
      if (!current()) { stop(); return; }
      send({ type: "unavailable", message });
      res.end();
      stop(false);
    };
    let directory = "";
    let fdPath = "";
    const flush = async () => {
      dirty = false;
      try {
        // inotify follows the inode after a rename. Stop instead of watching a
        // directory that is no longer at the path displayed in the browser.
        if ((await fs.readlink(fdPath)) !== directory) {
          unavailable("This folder moved or was deleted. Refresh to reopen its path.");
          return;
        }
        if (!current()) return;
        await fs.access(fdPath, constants.R_OK | constants.X_OK);
        if (current()) send({ type: "changed" });
      } catch {
        unavailable();
      }
    };
    function schedule() {
      if (stopped || !dirty || timer || checking || res.writableNeedDrain) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!current() || res.writableNeedDrain) return;
        checking = flush().finally(() => {
          checking = undefined;
          schedule();
        });
      }, COALESCE_MS);
      timer.unref();
    }
    this.views.set(id, { cookie, stop });
    this.lock.streams.set(stop, cookie);
    res.once("close", stop);
    res.on("drain", schedule);
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    try {
      const expanded = this.files.expand(input);
      const mounts = await readMounts(true);
      if (!current()) return;
      const local = (folder: string) => {
        const mount = mounts.find(({ path }) =>
          folder === path || folder.startsWith(path === "/" ? "/" : path + "/"),
        );
        return !mount || !remoteFileSystem.test(mount.fileSystem);
      };
      // Check lexical mountpoints before resolving an unavailable network share.
      if (!local(expanded)) { unavailable(); return; }
      directory = await this.files.resolve(expanded);
      if (!current()) return;
      if (!local(directory)) { unavailable(); return; }
      handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      if (!current()) return;
      fdPath = `/proc/self/fd/${handle.fd}`;
      if ((await fs.readlink(fdPath)) !== directory) {
        unavailable();
        return;
      }
      if (!current()) return;
      await fs.access(fdPath, constants.R_OK | constants.X_OK);
      if (!current()) return;
      watcher = watch(fdPath, { recursive: false, persistent: false }, () => {
        dirty = true;
        schedule();
      });
      watcher.on("error", () => unavailable());
      watcher.on("close", () => { if (!stopped) unavailable(); });
      if ((await fs.readlink(fdPath)) !== directory) {
        unavailable();
        return;
      }
      if (!current()) return;
      // The client performs a catch-up listing after this acknowledgment. A
      // change before subscription is then listed; later changes set dirty.
      send({ type: "ready" });
      starting = false;
      this.starting--;
      await done;
    } catch {
      unavailable();
    } finally {
      stop();
      // Do not close/reuse the descriptor while a check still references it.
      await checking;
      await handle?.close().catch(() => {});
      if (starting) this.starting--;
      this.slots--;
    }
  }
}
