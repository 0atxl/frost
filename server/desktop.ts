import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { DeletionTarget, Device, OperationResult, TrashEntry } from "../shared/types.js";
import { FileSystem, FileError, deletionIdentity, errorMessage } from "./filesystem.js";
import { withDeletionTarget } from "./deletion.js";

export function desktop<T>(
  command: string,
  data: Record<string, unknown> = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/usr/bin/python3",
      [fileURLToPath(new URL("./desktop.py", import.meta.url))],
      { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (command === "edit-text" && "text" in data && (error?.signal || error?.killed)) {
          reject(new FileError("The save was interrupted. Your draft is still open. Check the file before retrying or choose Download draft."));
          return;
        }
        try {
          const response = JSON.parse(stdout);
          if (response.error) reject(new FileError(response.error));
          else if (error)
            reject(new FileError("The desktop operation did not finish."));
          else resolve(response.result);
        } catch {
          reject(
            new FileError(
              "Desktop integration is unavailable. Frost needs Python GObject and GVfs in your desktop session.",
            ),
          );
        }
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify({ command, ...data }));
  });
}

export class DesktopFiles {
  constructor(private files: FileSystem) {}
  async devices() {
    const devices = await desktop<Device[]>("devices");
    return devices.filter(
      (device) =>
        !device.path ||
        (() => {
          try {
            this.files.expand(device.path);
            return true;
          } catch {
            return false;
          }
        })(),
    );
  }
  async listTrash() {
    const [system, legacy] = await Promise.all([
      desktop<TrashEntry[]>("list-trash"),
      this.files.listTrash(),
    ]);
    return [
      ...system.filter((item) => {
        try {
          this.files.expand(item.originalPath);
          return true;
        } catch {
          return false;
        }
      }),
      ...legacy.map((item) => ({ ...item, source: "legacy" as const })),
    ].sort((a, b) => b.trashedAt.localeCompare(a.trashedAt));
  }
  async trash(targets: (string | DeletionTarget)[], authorize = () => {}): Promise<OperationResult> {
    return this.files.exclusive(async () => {
      authorize();
      const result: OperationResult = {
        completed: [],
        errors: [],
        trashIds: [],
      };
      const committed = new Map<string, string>();
      for (const target of targets) {
        const input = typeof target === "string" ? target : target.path;
        try {
          authorize();
          let selection = target;
          if (typeof selection === "string") {
            const source = await this.files.mutationPath(input);
            const identity = deletionIdentity(await lstat(source, { bigint: true }));
            if (!identity) throw new FileError("This item cannot be moved to Trash.");
            selection = { path: source, identity };
          }
          const token = await withDeletionTarget(this.files, selection, (parent, entry) => {
            authorize();
            return desktop<string>("trash", {
              path: entry.location,
              parent: [String(parent.stat.dev), String(parent.stat.ino)],
              entry: [String(entry.stat.dev), String(entry.stat.ino), String(entry.stat.ctimeNs)],
            });
          });
          result.completed.push(input);
          committed.set(token, selection.path);
        } catch (error) {
          result.errors.push({
            path: input,
            message: errorMessage(error),
          });
        }
      }
      if (committed.size) {
        // GVfs can refresh its listing after the payload has already committed.
        // A missing Undo ID must never turn a completed move into a failure.
        const items = await desktop<TrashEntry[]>("list-trash").catch(() => []);
        for (const item of items) {
          const token = item.id.slice(-32);
          if (committed.get(token) === item.originalPath) result.trashIds!.push(item.id);
        }
      }
      return result;
    });
  }
  async restore(id: string) {
    if (!id.startsWith("system:")) return this.files.restore(id);
    return this.files.exclusive(async () => {
      const item = (await this.listTrash()).find((item) => item.id === id);
      if (!item) throw new FileError("This item is no longer in Trash.");
      const destination = await this.files.restoreDestination(
        item.originalPath,
      );
      await desktop("restore", { id, destination });
      return this.files.entry(destination);
    });
  }
  async deleteTrash(ids: string[]): Promise<OperationResult> {
    const result: OperationResult = { completed: [], errors: [] };
    // Validate against the visible snapshot before allowing any destructive call.
    const known = new Set((await this.listTrash()).map((item) => item.id));
    for (const id of ids) {
      try {
        if (!known.has(id))
          throw new FileError("This item is no longer in Trash.");
        if (id.startsWith("system:"))
          await this.files.exclusive(() => desktop("delete-trash", { id }));
        else {
          const legacy = await this.files.deleteTrash([id]);
          if (legacy.errors.length)
            throw new FileError(legacy.errors[0].message);
        }
        result.completed.push(id);
      } catch (error) {
        result.errors.push({ path: id, message: (error as Error).message });
      }
    }
    return result;
  }
}
