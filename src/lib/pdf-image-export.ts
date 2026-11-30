import type { PDFDocumentProxy } from "pdfjs-dist";
import { MAX_CONVERSION_SOURCE_BYTES, MAX_PDF_PAGE_BYTES, MAX_PDF_PAGE_PIXELS } from "../../shared/conversion";
import type { FileEntry } from "../../shared/types";
import { api, fileUrl } from "./api";
import { untilAborted } from "./media-thumbnail";

export async function loadExportPdf(file: FileEntry, signal: AbortSignal) {
  const [head, { openPdf }] = await Promise.all([api.checkMedia(file, signal), import("./pdf")]);
  signal.throwIfAborted();
  const version = head.headers.get("ETag");
  if (!version) throw new Error("Frost could not identify this PDF. Reopen Convert to try again.");
  if (Number(head.headers.get("Content-Length")) > MAX_CONVERSION_SOURCE_BYTES)
    throw new Error("Choose a PDF of 100 MiB or smaller.");
  const task = openPdf(fileUrl(file), {
    httpHeaders: { "If-Match": version }, disableAutoFetch: true, disableStream: true,
    maxImageSize: 64_000_000, canvasMaxAreaInBytes: MAX_PDF_PAGE_PIXELS * 4, stopAtErrors: true,
  });
  const destroy = () => { void task.destroy().catch(() => {}); };
  signal.addEventListener("abort", destroy, { once: true });
  try {
    return { doc: await untilAborted(task.promise, signal), version };
  } catch (error) {
    signal.removeEventListener("abort", destroy);
    if (!signal.aborted) destroy();
    if (error instanceof Error && error.name === "PasswordException")
      throw new Error("This PDF is password protected. Choose an unlocked copy.");
    throw error;
  }
}

type PageSpan = { first: number; last: number };

// Merge overlapping ranges before counting. Even "all pages" needs only one span.
export function pageSelection(total: number, range: string | null): { spans: PageSpan[]; count: number; error?: string } {
  if (range === null) return { spans: [{ first: 1, last: total }], count: total };
  const spans: PageSpan[] = [];
  for (const item of range.split(",")) {
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(item.trim());
    if (!match) return { spans: [], count: 0, error: "Enter page numbers or ranges, such as 1,3-5." };
    const first = Number(match[1]), last = Number(match[2] ?? match[1]);
    if (first < 1 || first > last || last > total)
      return { spans: [], count: 0, error: `Choose pages from 1 to ${total}. Put the lower number first in each range.` };
    spans.push({ first, last });
  }
  const merged: PageSpan[] = [];
  for (const span of spans.sort((a, b) => a.first - b.first)) {
    const previous = merged.at(-1);
    if (previous && span.first <= previous.last + 1) previous.last = Math.max(previous.last, span.last);
    else merged.push(span);
  }
  return { spans: merged, count: merged.reduce((count, span) => count + span.last - span.first + 1, 0) };
}

export async function renderPagePng(doc: PDFDocumentProxy, pageNumber: number, dpi: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const page = await untilAborted(doc.getPage(pageNumber), signal);
  const canvas = document.createElement("canvas");
  try {
    signal.throwIfAborted();
    // PDF.js includes the crop box, user unit and intrinsic page rotation.
    const viewport = page.getViewport({ scale: dpi / 72 });
    const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
    if (!(width > 0 && height > 0 && width * height <= MAX_PDF_PAGE_PIXELS && Math.max(width, height) <= 32767))
      throw new Error("This page is too large at this resolution. Choose a lower resolution or skip the page.");
    canvas.width = width;
    canvas.height = height;
    const render = page.render({ canvas, viewport, background: "white" });
    const cancel = () => render.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await render.promise;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    signal.throwIfAborted();
    const png = await untilAborted(new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => blob?.size ? resolve(blob) : reject(new Error("Could not encode this page.")), "image/png");
    }), signal);
    if (png.size > MAX_PDF_PAGE_BYTES) throw new Error("This page is too large. Choose a lower resolution.");
    return png;
  } finally {
    canvas.width = canvas.height = 0;
    page.cleanup();
  }
}
