import path from "node:path";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { isImageFormat } from "../shared/conversion.js";
import type { CopyEditorInfo, ImageEdit, PageEdit } from "../shared/editing.js";
import { imageEncoder, openImage, readSource } from "./conversion.js";
import { classify, FileError, type FileSystem } from "./filesystem.js";
import { saveGeneratedCopy } from "./transfer.js";

const versionOf = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const quarterTurn = (value: unknown) => [0, 90, 180, 270].includes(value as number);
const pixel = (value: unknown, min: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= min;

async function openPdf(data: Buffer) {
  const { default: pdfLib } = await import("pdf-lib");
  const doc = await pdfLib.PDFDocument.load(data, { updateMetadata: false });
  if (doc.getPageCount() > 2000) throw new FileError("Choose a PDF with at most 2,000 pages.");
  return doc;
}
export async function copyEditorInfo(files: FileSystem, input: string): Promise<CopyEditorInfo> {
  const data = await readSource(files, input);
  const version = versionOf(data);
  const { kind } = classify(input, false);
  if (kind === "pdf") return { kind, version, pages: (await openPdf(data)).getPageCount() };
  if (kind !== "image") throw new FileError("Choose an image or PDF.");
  const { image, metadata } = await openImage(data);
  const preview = await image.resize(720, 480, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
  return {
    kind, version, ...metadata.autoOrient, preview: "data:image/png;base64," + preview.toString("base64"),
    format: isImageFormat(metadata.format) ? metadata.format : "png",
  };
}

async function editedImage(data: Buffer, edit: Partial<ImageEdit>) {
  const { image, metadata } = await openImage(data);
  const { crop, rotation, width, format } = edit;
  if (!crop || !pixel(crop.left, 0) || !pixel(crop.top, 0) || !pixel(crop.width, 1) || !pixel(crop.height, 1) ||
      crop.left + crop.width > metadata.autoOrient.width || crop.top + crop.height > metadata.autoOrient.height ||
      !isImageFormat(format) || typeof rotation !== "number" || !quarterTurn(rotation) || typeof width !== "number" || !pixel(width, 1))
    throw new FileError("Choose a crop inside the image, a quarter turn, and a positive output width.");
  const sideways = rotation % 180 !== 0;
  const height = Math.max(1, Math.round(width * (sideways ? crop.width / crop.height : crop.height / crop.width)));
  if (width * height > 64_000_000 || Math.max(width, height) > 65535)
    throw new FileError("The resized image exceeds the output dimensions. Choose a smaller width.");
  // Extract in oriented coordinates. A second pipeline keeps the user's
  // quarter turn after the crop regardless of Sharp's operation ordering.
  const cropped = await image.extract(crop).toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  const output = sharp(cropped.data, { raw: cropped.info }).rotate(rotation).resize(width, height, { fit: "fill" });
  return { data: await imageEncoder(output, format).toBuffer(), ext: format === "jpeg" ? "jpg" : format };
}

async function editedPdf(data: Buffer, pages: PageEdit[]) {
  const source = await openPdf(data);
  if (!Array.isArray(pages) || !pages.length || pages.length > source.getPageCount() ||
      pages.some((item) => !item || !pixel(item.page, 1) || item.page > source.getPageCount() || !quarterTurn(item.rotation)) ||
      new Set(pages.map((item) => item.page)).size !== pages.length)
    throw new FileError("Keep at least one page and use each original page at most once.");
  const { default: pdfLib } = await import("pdf-lib");
  const output = await pdfLib.PDFDocument.create();
  const copied = await output.copyPages(source, pages.map((item) => item.page - 1));
  copied.forEach((page, index) => {
    page.setRotation(pdfLib.degrees((page.getRotation().angle + pages[index].rotation) % 360));
    output.addPage(page);
  });
  return { data: Buffer.from(await output.save()), ext: "pdf" };
}

export function saveEditedCopy(files: FileSystem, input: string, version: string, edits: unknown, authorize: () => void) {
  const source = files.expand(input);
  return saveGeneratedCopy(files, path.dirname(source), authorize, async () => {
    const data = await readSource(files, source);
    if (version !== versionOf(data)) throw new FileError("The source changed. Reopen the editor to use its current contents.", 409);
    if (!edits || typeof edits !== "object") throw new FileError("Choose edits to save.");
    const { kind } = classify(source, false);
    if (kind !== "pdf" && kind !== "image") throw new FileError("Choose an image or PDF.");
    const output = kind === "pdf" ? await editedPdf(data, edits as PageEdit[]) : await editedImage(data, edits as ImageEdit);
    return { name: path.parse(source).name + " - edited." + output.ext, data: output.data };
  });
}
