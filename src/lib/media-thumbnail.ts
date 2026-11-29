// PDF.js and the browser's media and canvas APIs can stop sending events.
// Let the owner reach its cleanup block even if the operation never settles.
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function sizeThumbnail(canvas: HTMLCanvasElement, width: number, height: number) {
  if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height)))
    throw new Error("Invalid thumbnail dimensions");
  // Three device pixels per CSS pixel at the grid tile's maximum size.
  const scale = Math.min(192 / width, 168 / height, 1);
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  return scale;
}

export function encodeThumbnail(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob?.size) resolve(blob);
      else reject(new Error("Could not encode thumbnail"));
    }, "image/webp", 0.8);
  });
}

export async function videoThumbnail(url: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const video = document.createElement("video");
  const canvas = document.createElement("canvas");
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.preload = "auto";
  try {
    const frame = new Promise<void>((resolve, reject) => {
      const ready = () => {
        if (!video.seeking && video.readyState >= video.HAVE_CURRENT_DATA) resolve();
      };
      video.onloadedmetadata = () => {
        try {
          if (Number.isFinite(video.duration) && video.duration > 0)
            video.currentTime = Math.min(1, video.duration * 0.1);
          ready();
        } catch (error) {
          reject(error);
        }
      };
      video.onloadeddata = video.onseeked = ready;
      video.onerror = () => reject(new Error("Could not decode video"));
      video.src = url;
    });
    await untilAborted(frame, signal);
    signal.throwIfAborted();
    sizeThumbnail(canvas, video.videoWidth, video.videoHeight);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas unavailable");
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    return await untilAborted(encodeThumbnail(canvas), signal);
  } finally {
    video.onloadedmetadata = video.onloadeddata = video.onseeked = video.onerror = null;
    video.pause();
    video.removeAttribute("src");
    video.load();
    canvas.width = canvas.height = 0;
  }
}
