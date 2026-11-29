import { getDocument, GlobalWorkerOptions, PDFWorker, type PDFDocumentLoadingTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { encodeThumbnail, sizeThumbnail, untilAborted } from "./media-thumbnail";

GlobalWorkerOptions.workerSrc = workerUrl;

export function openPdf(url: string, options?: Parameters<typeof getDocument>[0]) {
  return getDocument({ ...options, url, withCredentials: true });
}

export async function pdfThumbnail(url: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const canvas = document.createElement("canvas");
  const port = new Worker(workerUrl, { type: "module" });
  let worker: PDFWorker | undefined;
  let task: PDFDocumentLoadingTask | undefined;
  try {
    worker = PDFWorker.create({ port });
    task = openPdf(url, {
      worker,
      disableAutoFetch: true,
      disableStream: true,
      stopAtErrors: true,
    });
    const doc = await untilAborted(task.promise, signal);
    signal.throwIfAborted();
    const page = await untilAborted(doc.getPage(1), signal);
    signal.throwIfAborted();
    const { width, height } = page.getViewport({ scale: 1 });
    const scale = sizeThumbnail(canvas, width, height);
    const render = page.render({ canvas, viewport: page.getViewport({ scale }) });
    try {
      await untilAborted(render.promise, signal);
    } finally {
      if (signal.aborted) render.cancel();
    }
    signal.throwIfAborted();
    return await untilAborted(encodeThumbnail(canvas), signal);
  } finally {
    canvas.width = canvas.height = 0;
    try {
      // Give PDF.js a chance to close streams and free page resources. A
      // stalled worker may never acknowledge its terminate message.
      if (task) await untilAborted(task.destroy(), AbortSignal.timeout(500)).catch(() => {});
    } finally {
      worker?.destroy();
      port.terminate();
    }
  }
}
