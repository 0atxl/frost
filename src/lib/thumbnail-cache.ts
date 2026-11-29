import { ByteCache } from "../../shared/byte-cache";
import type { FileEntry } from "../../shared/types";
import { fileUrl, thumbnailUrl } from "./api";
import { untilAborted, videoThumbnail } from "./media-thumbnail";

type Subscriber = { loaded: (blob: Blob) => void; failed: () => void };
type Job = {
  key: string;
  file: FileEntry;
  generation: number;
  controller: AbortController;
  subscribers: Set<Subscriber>;
};
const cache = new ByteCache<Blob>(32 * 1024 * 1024);
const pending = new Map<string, Job>();
let queue: Job[] = [];
let generation = 0;
let active = 0;

export function thumbnailKey(file: FileEntry) {
  return `${file.path}\0${file.modified}\0${file.size}\0${file.kind}`;
}
export function clearThumbnailCache() {
  generation++;
  cache.clear();
  for (const job of pending.values()) job.controller.abort();
  pending.clear();
  queue = [];
}
async function load(file: FileEntry, signal: AbortSignal) {
  if (file.kind === "pdf") {
    const { pdfThumbnail } = await untilAborted(import("./pdf"), signal);
    return pdfThumbnail(fileUrl(file), signal);
  }
  if (file.kind === "video") return videoThumbnail(fileUrl(file), signal);
  const response = await fetch(thumbnailUrl(file), {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  if (response.status === 401 && !signal.aborted)
    window.dispatchEvent(new Event("frost:locked"));
  if (!response.ok) throw new Error("Thumbnail unavailable");
  return response.blob();
}
async function run(job: Job) {
  const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(10_000)]);
  try {
    const blob = await load(job.file, signal);
    if (signal.aborted || job.generation !== generation) return;
    cache.set(job.key, blob, blob.size);
    for (const subscriber of job.subscribers) subscriber.loaded(blob);
  } catch {
    if (!job.controller.signal.aborted && job.generation === generation)
      for (const subscriber of job.subscribers) subscriber.failed();
  } finally {
    if (pending.get(job.key) === job) pending.delete(job.key);
    active--;
    drain();
  }
}
function drain() {
  while (active < 2 && queue.length) {
    const job = queue.shift()!;
    if (job.controller.signal.aborted || !job.subscribers.size) continue;
    active++;
    void run(job);
  }
}
export function requestThumbnail(
  file: FileEntry,
  subscriber: Subscriber,
): () => void {
  const key = thumbnailKey(file);
  const cached = cache.get(key);
  if (cached) {
    subscriber.loaded(cached);
    return () => {};
  }
  cache.deleteWhere((old) => old.startsWith(file.path + "\0") && old !== key);
  let job = pending.get(key);
  if (!job) {
    job = {
      key,
      file,
      generation,
      controller: new AbortController(),
      subscribers: new Set(),
    };
    pending.set(key, job);
    queue.push(job);
  }
  job.subscribers.add(subscriber);
  drain();
  return () => {
    job.subscribers.delete(subscriber);
    if (!job.subscribers.size && pending.get(key) === job) {
      job.controller.abort();
      pending.delete(key);
      queue = queue.filter((queued) => queued !== job);
    }
  };
}
