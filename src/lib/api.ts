import type {
  DeletionTarget,
  DirectoryListing,
  FileEntry,
  OperationResult,
  Session,
  TextPreview,
  TrashEntry,
  LockStatus,
  Device,
  DesktopApplication,
  FindResponse,
} from "../../shared/types";
import { OperationCanceled, type ConflictAnswer, type ControlAction, type OperationEvent, type OperationProgress } from "../../shared/progress";
import type { FolderBranch } from "../../shared/folder-map";
import type { UsageCursor, UsageEvent } from "../../shared/space-usage";
import type {
  CollectionAddOutcome, CollectionAddResult, CollectionCatalog, CollectionEvent, CollectionFilterEvent,
  CollectionFilterSettings, CollectionSummary, SavedCollectionFilter,
} from "../../shared/collections";
import type { FolderWatchEvent } from "../../shared/folder-watch";
import type { ArchiveListing } from "../../shared/archives";
import type { ConversionRequest, ConversionResult, PdfPageImageRequest } from "../../shared/conversion";
import type { CopyEditorInfo, ImageEdit, PageEdit, TextSaveResult, TextSnapshot } from "../../shared/editing";
import { MAX_JSON_BODY_BYTES, MAX_OPERATION_PATHS, MAX_SCREENSHOT_BYTES } from "../../shared/request-limits";
export type OnProgress = (progress: OperationProgress, measuredAt: number) => void;
let token = "";
async function responseFor(url: string, options?: RequestInit) {
  const requestToken = token;
  const response = await fetch(url, {
    credentials: "same-origin",
    ...options,
    headers: {
      "Content-Type": "application/json",
      "X-Frost-Token": requestToken,
      ...options?.headers,
    },
  });
  if (!response.ok) {
    if (response.status === 401 && requestToken === token &&
        !options?.signal?.aborted && !url.startsWith("/api/auth/")) {
      token = "";
      window.dispatchEvent(new Event("frost:locked"));
    }
    const result = await response.json().catch(() => ({
      error: "Frost could not connect. Check that the local server is running.",
    }));
    throw new Error(result.error || "The operation failed.");
  }
  return response;
}
async function request<T>(url: string, options?: RequestInit): Promise<T> {
  return (await responseFor(url, options)).json();
}
function post<T>(url: string, data: unknown, signal?: AbortSignal) {
  return request<T>(url, { method: "POST", body: JSON.stringify(data), signal });
}
async function streamCollection<T>(query: Record<string, string>, signal: AbortSignal, update: (events: T[]) => void) {
  const response = await responseFor(`/api/collections?${new URLSearchParams(query)}`, { signal });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Collection updates are unavailable.");
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop()!;
      if (lines.length) update(lines.map((line) => JSON.parse(line)));
    }
    if (pending) throw new Error("The collection connection closed before all updates arrived.");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
function progressBody(data: Record<string, unknown>) {
  return JSON.stringify({ ...data, progress: true });
}

function transferData(paths: string[], destination: string, mode: "copy" | "move", conflicts: boolean, filesOnly: boolean, identities?: string[]) {
  return { paths, destination, mode, conflicts, identities, filesOnly: filesOnly || undefined };
}

export function shelfRequestLimits(paths: string[], destination: string, identities?: string[]) {
  if (paths.length > MAX_OPERATION_PATHS) return { transferTooLarge: true, zipTooLarge: true };
  const exceedsLimit = (data: Record<string, unknown>) =>
    new TextEncoder().encode(progressBody(data)).length > MAX_JSON_BODY_BYTES;
  // Copy and move have the same encoded length.
  const transferTooLarge = exceedsLimit(transferData(paths, destination, "move", true, true, identities));
  return { transferTooLarge, zipTooLarge: exceedsLimit({ paths, destination, identities }) };
}

async function operation<T>(url: string, data: Record<string, unknown>, onProgress?: OnProgress,
  signal?: AbortSignal, onCompleted?: (source: string, moved?: boolean) => void): Promise<T> {
  if (!onProgress) return post<T>(url, data);
  const response = await responseFor(url, {
    method: "POST",
    body: progressBody(data),
    signal,
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Operation updates are unavailable. Check the destination before retrying.");
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        throw new Error("Connection lost. The operation may still be running. Check the destination before retrying.");
      }
      pending += decoder.decode(chunk.value, { stream: !chunk.done });
      let newline: number;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (!line) continue;
        const event: OperationEvent<T> = JSON.parse(line);
        if (event.type === "progress") onProgress(event.progress, event.measuredAt);
        else if (event.type === "completed") onCompleted?.(event.source, event.moved);
        else if (event.type === "result") return event.result;
        else if (event.type === "canceled") throw new OperationCanceled();
        else throw new Error(event.error);
      }
      if (chunk.done)
        throw new Error("The progress connection ended before a result arrived. Check the destination before retrying.");
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export const api = {
  async watchFolder(
    id: string,
    path: string,
    signal: AbortSignal,
    update: (event: FolderWatchEvent) => void,
  ) {
    const response = await responseFor(
      `/api/folder-watch?${new URLSearchParams({ id, path })}`,
      { signal },
    );
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Folder updates are unavailable.");
    const decoder = new TextDecoder();
    let pending = "";
    try {
      while (true) {
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) throw new Error("The folder update connection closed.");
        pending += decoder.decode(chunk.value, { stream: true });
        let end: number;
        while ((end = pending.indexOf("\n")) >= 0) {
          const event: FolderWatchEvent = JSON.parse(pending.slice(0, end));
          pending = pending.slice(end + 1);
          signal.throwIfAborted();
          update(event);
          if (event.type === "unavailable") return;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  },
  async spaceUsage(
    input: { id: string; path: string; start: boolean; cursor?: UsageCursor },
    signal: AbortSignal,
    update: (event: UsageEvent) => void,
  ) {
    const response = await responseFor("/api/space-usage", {
      method: "POST", body: JSON.stringify(input), signal,
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Space usage updates are unavailable.");
    const decoder = new TextDecoder();
    let pending = "", received = false;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        pending += decoder.decode(chunk.value, { stream: true });
        let end: number;
        while ((end = pending.indexOf("\n")) >= 0) {
          const event: UsageEvent = JSON.parse(pending.slice(0, end));
          pending = pending.slice(end + 1);
          if (event.type === "error") throw new Error(event.error);
          if (event.type === "folder") received = true;
          update(event);
        }
      }
      if (!received || input.start) throw new Error("The scan connection closed. Open space usage again.");
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  },
  controlOperation: (id: string, action: ControlAction) =>
    post<{ ok: boolean }>("/api/operation-control", { id, action }),
  answerConflict: (id: string, conflict: string, answer: ConflictAnswer) =>
    post<{ ok: boolean }>("/api/transfer-conflict", { id, conflict, ...answer }),
  lockStatus: () => request<LockStatus>("/api/auth/status"),
  async unlock(key: string, setup = false) {
    const status = await post<LockStatus>("/api/auth/unlock", { key, setup });
    // Retire the old token before the newly unlocked app requests its session.
    token = "";
    return status;
  },
  lock: () => post<{ ok: boolean }>("/api/auth/lock", {}),
  activity: () => post<{ ok: boolean }>("/api/auth/activity", {}),
  lockSettings: (idleMinutes: number) =>
    post<LockStatus>("/api/auth/settings", { idleMinutes }),
  changeKey: (currentKey: string, newKey: string) =>
    post<{ ok: boolean }>("/api/auth/key", { currentKey, newKey }),
  devices: () => request<Device[]>("/api/devices"),
  checkMedia: (file: FileEntry, signal: AbortSignal) =>
    responseFor(fileUrl(file), { method: "HEAD", cache: "no-store", signal }),
  openExternal: (path: string, application?: string) =>
    post<{ ok: boolean }>("/api/open", { path, application }),
  applications: (path: string, signal?: AbortSignal) =>
    request<DesktopApplication[]>(
      `/api/applications?${new URLSearchParams({ path })}`,
      { signal },
    ),
  find: (
    path: string,
    query: string,
    mode: "names" | "contents",
    recursive: boolean,
    hidden: boolean,
    signal?: AbortSignal,
  ) =>
    request<FindResponse>(
      `/api/find?${new URLSearchParams({ path, query, mode, recursive: recursive ? "1" : "0", hidden: hidden ? "1" : "0" })}`,
      { signal },
    ),
  async session() {
    const session = await request<Session>("/api/session");
    token = session.token;
    return session;
  },
  branch: (root: string, path: string, hidden: boolean, limit: number, pin: string, signal: AbortSignal) =>
    request<FolderBranch>(`/api/branch?${new URLSearchParams({ root, path, hidden: hidden ? "1" : "0", limit: String(limit), pin })}`, { signal }),
  entry: (path: string, signal?: AbortSignal) =>
    request<FileEntry>(`/api/entry?${new URLSearchParams({ path })}`, { signal }),
  list: (path: string, hidden: boolean, signal?: AbortSignal) =>
    request<DirectoryListing>(
      `/api/list?${new URLSearchParams({ path, hidden: hidden ? "1" : "0" })}`,
      { signal },
    ),
  text: (path: string, signal?: AbortSignal) =>
    request<TextPreview>(`/api/text?${new URLSearchParams({ path })}`, {
      signal,
    }),
  archivePreview: (path: string, signal: AbortSignal) =>
    request<ArchiveListing>(`/api/archive-preview?${new URLSearchParams({ path })}`, { signal }),
  listCollections: (signal?: AbortSignal) =>
    request<CollectionCatalog>("/api/collections?catalog=1", { signal }),
  collection: (id: string, signal: AbortSignal, update: (events: CollectionEvent[]) => void) =>
    streamCollection({ id }, signal, update),
  collectionFilter: (id: string, signal: AbortSignal, update: (events: CollectionFilterEvent[]) => void) =>
    streamCollection({ filter: id }, signal, update),
  saveCollectionFilter: (settings: CollectionFilterSettings, id?: string) =>
    post<SavedCollectionFilter>("/api/collections", { ...settings, action: id ? "edit-filter" : "create-filter", id }),
  deleteCollectionFilter: (id: string) =>
    post<{ ok: boolean }>("/api/collections", { action: "delete-filter", id }),
  createCollection: (name: string, signal?: AbortSignal) =>
    post<CollectionSummary>("/api/collections", { action: "create", name }, signal),
  deleteCollection: (id: string) =>
    post<{ ok: boolean }>("/api/collections", { action: "delete", id }),
  removeCollectionReference: (id: string, path: string) =>
    post<{ ok: boolean }>("/api/collections", { action: "remove", id, path }),
  setCollectionLabel: (id: string, path: string, label: string, present: boolean) =>
    post<{ labels: string[] }>("/api/collections", { action: present ? "add-label" : "remove-label", id, path, label }),
  async addToCollection(id: string, sources: string[], signal?: AbortSignal): Promise<CollectionAddOutcome> {
    const result: CollectionAddOutcome = { added: 0, errors: [] };
    const encoder = new TextEncoder();
    let batch: string[] = [];
    let bytes = 0;
    async function submit(nextIndex: number) {
      try {
        const saved = await post<CollectionAddResult>("/api/collections", { action: "add", id, paths: batch }, signal);
        result.added += saved.added;
        result.errors.push(...saved.errors);
        batch = [];
        bytes = 0;
        return true;
      } catch (error) {
        result.interruption = { message: (error as Error).message, unconfirmed: batch, notSubmitted: sources.slice(nextIndex) };
        return false;
      }
    }
    for (let index = 0; index < sources.length; index++) {
      const source = sources[index];
      const size = encoder.encode(JSON.stringify(source)).length + 1;
      if (batch.length && (batch.length === 500 || bytes + size > 60 * 1024)) {
        if (!await submit(index)) return result;
      }
      batch.push(source);
      bytes += size;
    }
    if (batch.length) await submit(sources.length);
    return result;
  },
  mkdir: (parent: string, name: string) =>
    post<FileEntry>("/api/folders", { parent, name }),
  convert: (data: ConversionRequest, signal: AbortSignal) =>
    post<ConversionResult>("/api/convert", data, signal),
  savePdfPageImage({ path, version, page, format, dpi }: PdfPageImageRequest, png: Blob, signal: AbortSignal) {
    const params = new URLSearchParams({ path, page: String(page), format, dpi: String(dpi) });
    return request<{ path: string; name: string }>(`/api/pdf-page-image?${params}`, {
      method: "POST", headers: { "Content-Type": "image/png", "If-Match": version }, body: png, signal,
    });
  },
  copyEditor: (path: string, signal: AbortSignal) =>
    request<CopyEditorInfo>(`/api/edit-copy?${new URLSearchParams({ path })}`, { signal }),
  saveEditedCopy: (path: string, version: string, edits: ImageEdit | PageEdit[], signal: AbortSignal) =>
    post<{ name: string; path: string }>("/api/edit-copy", { path, version, edits }, signal),
  textEditor: (path: string, signal: AbortSignal) =>
    request<TextSnapshot>(`/api/edit-text?${new URLSearchParams({ path })}`, { signal }),
  saveText: (path: string, version: string, text: string, signal: AbortSignal) =>
    post<TextSaveResult>("/api/edit-text", { path, version, text }, signal),
  async saveScreenshot(parent: string, png: Blob) {
    if (png.size > MAX_SCREENSHOT_BYTES)
      throw new Error("Screenshots must be 32 MiB or smaller.");
    return request<Pick<FileEntry, "name" | "path" | "deletionIdentity">>(
      `/api/screenshot?${new URLSearchParams({ parent })}`,
      { method: "POST", headers: { "Content-Type": "image/png" }, body: png },
    );
  },
  rename: (path: string, name: string, identity?: string) =>
    post<FileEntry>("/api/rename", { path, name, identity: identity ?? "" }),
  compress: (paths: string[], onProgress?: OnProgress, destination?: string, identities?: string[]) =>
    operation<Pick<FileEntry, "name" | "path" | "deletionIdentity">>("/api/compress", { paths, destination, identities }, onProgress),
  extract: (path: string, onProgress?: OnProgress) =>
    operation<Pick<FileEntry, "name" | "path" | "deletionIdentity">>("/api/extract", { path }, onProgress),
  transfer: (paths: string[], destination: string, mode: "copy" | "move", onProgress?: OnProgress,
    signal?: AbortSignal, onCompleted?: (source: string, moved?: boolean) => void, filesOnly = false, identities?: string[]) =>
    operation<OperationResult>("/api/transfer", transferData(paths, destination, mode, !!onProgress, filesOnly, identities),
      onProgress, signal, onCompleted),
  async deleteSelection(targets: DeletionTarget[], permanent: boolean) {
    const route = permanent ? "/api/delete" : "/api/trash";
    const trashIds: string[] = [];
    const result: OperationResult = { completed: [], errors: [], trashIds };
    const encoder = new TextEncoder();
    let batch: DeletionTarget[] = [];
    let bytes = 0;
    async function submit() {
      try {
        const response = await post<OperationResult>(route, { targets: batch });
        result.completed.push(...response.completed);
        result.errors.push(...response.errors);
        trashIds.push(...(response.trashIds ?? []));
      } catch (error) {
        result.errors.push(...batch.map(({ path }) => ({
          path,
          message: `Frost could not confirm the outcome. ${(error as Error).message}`,
        })));
        return false;
      }
      batch = [];
      bytes = 0;
      return true;
    }
    for (const [index, target] of targets.entries()) {
      const size = encoder.encode(JSON.stringify(target)).length + 1;
      if (batch.length && (batch.length === 500 || bytes + size > 60 * 1024)) {
        if (!(await submit())) {
          for (const { path } of targets.slice(index))
            result.errors.push({ path, message: "No request was sent for this item." });
          return result;
        }
      }
      batch.push(target);
      bytes += size;
    }
    if (batch.length) await submit();
    return result;
  },
  listTrash: () => request<TrashEntry[]>("/api/trash"),
  restore: (id: string) => post<FileEntry>("/api/restore", { id }),
  deleteTrash: (ids: string[]) =>
    post<OperationResult>("/api/trash/delete", { ids }),
};
export function fileUrl(file: FileEntry, download = false) {
  return `/api/file?${new URLSearchParams({ path: file.path, v: file.modified, ...(download ? { download: "1" } : {}) })}`;
}
export function thumbnailUrl(file: FileEntry) {
  return file.extension === "svg"
    ? fileUrl(file)
    : `/api/thumbnail?${new URLSearchParams({ path: file.path, v: file.modified })}`;
}
