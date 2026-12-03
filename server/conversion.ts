import path from "node:path";
import sharp from "sharp";
import { isImageFormat, isWordDocument, MAX_CONVERSION_SOURCE_BYTES, MAX_PDF_PAGE_PIXELS,
  type ConversionResult, type ConversionTarget, type ImageFormat, type PdfPageImageRequest } from "../shared/conversion.js";
import { imagePdf, editableWord, PdfPageErrors, wordPdf } from "./document-conversion.js";
import { classify, errorMessage, FileError, fileETag, type FileSystem } from "./filesystem.js";
import { saveGeneratedCopy } from "./transfer.js";

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

export async function readSource(files: FileSystem, input: string) {
  const { handle, stat } = await files.openRegularFile(input);
  try {
    if (stat.size > MAX_CONVERSION_SOURCE_BYTES) throw new FileError("Choose a file of 100 MiB or smaller.");
    const data = Buffer.allocUnsafe(Number(stat.size));
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== data.length || (await handle.stat({ bigint: true })).ctimeNs !== stat.ctimeNs)
      throw new FileError("The file changed while Frost was reading it. Try again.");
    return data;
  } finally {
    await handle.close();
  }
}

function checkRasterHeader(data: Buffer) {
  if (data.subarray(0, 8).equals(pngSignature)) {
    // The PNG loader can report one page for APNG. Its animation control
    // chunk precedes the first image data chunk.
    for (let offset = 8; offset + 12 <= data.length; offset += 12 + data.readUInt32BE(offset)) {
      const chunk = data.toString("latin1", offset + 4, offset + 8);
      if (chunk === "IDAT" || chunk === "IEND") break;
      if (chunk === "acTL") throw new FileError("Animated images are not supported.");
    }
    return;
  }
  const header = data.toString("hex", 0, 4);
  if (header.startsWith("ffd8ff") ||
      (header === "52494646" && data.toString("latin1", 8, 12) === "WEBP") ||
      ["GIF87a", "GIF89a"].includes(data.toString("latin1", 0, 6)) ||
      ["49492a00", "4d4d002a", "49492b00", "4d4d002b"].includes(header) ||
      data.toString("latin1", 4, 8) === "ftyp") return;
  throw new FileError("Unsupported image. Choose a still JPEG, PNG, WebP, GIF, TIFF, or HEIF/AVIF image.");
}

export async function openImage(data: Buffer) {
  checkRasterHeader(data);
  const image = sharp(data, { limitInputPixels: 64_000_000 });
  const metadata = await image.metadata();
  if ((metadata.pages ?? 1) > 1) throw new FileError("Animated and multipage images are not supported.");
  if (metadata.width * metadata.height > 64_000_000) throw new FileError("Choose an image of 64 megapixels or smaller.");
  if (!["jpeg", "png", "webp", "gif", "tiff", "heif"].includes(metadata.format))
    throw new FileError("This image format is not supported.");
  return { image: image.autoOrient(), metadata };
}

export function imageEncoder(image: ReturnType<typeof sharp>, format: ImageFormat, clean = false) {
  if (format === "jpeg") return image.flatten({ background: "white" }).jpeg({ quality: 92, chromaSubsampling: "4:4:4" });
  if (format === "webp") return image.webp(clean ? { lossless: true } : { quality: 90 });
  return image.png();
}

export function savePdfPageImage(files: FileSystem, request: PdfPageImageRequest, png: Buffer, authorize: () => void) {
  const { version, page, format, dpi } = request;
  const source = files.expand(request.path);
  return saveGeneratedCopy(files, path.dirname(source), authorize, async () => {
    const { handle, stat } = await files.openRegularFile(source);
    try {
      if (version !== fileETag(stat)) throw new FileError("The PDF changed. Reopen Convert to use the current file.", 409);
    } finally {
      await handle.close();
    }
    if (!png.subarray(0, 8).equals(pngSignature)) throw new FileError("This page is not a PNG image.");
    const image = sharp(png, { limitInputPixels: MAX_PDF_PAGE_PIXELS });
    const data = await imageEncoder(image, format).withDensity(dpi).toBuffer();
    const ext = format === "jpeg" ? "jpg" : "png";
    return { name: path.parse(source).name + "." + ext, stemSuffix: " - page " + String(page).padStart(3, "0"), data };
  });
}

async function encodeImage(files: FileSystem, source: string, target: ImageFormat | "clean") {
  if (classify(source, false).kind !== "image") throw new FileError("Choose an image for this format.");
  const { image, metadata } = await openImage(await readSource(files, source));
  const format = target === "clean" ? metadata.format : target;
  if (!isImageFormat(format)) throw new FileError("Remove metadata supports JPEG, PNG, and WebP.");
  // Sharp strips EXIF (including GPS), XMP, IPTC and ICC by default.
  // Apply the orientation to the pixels before discarding the EXIF tag.
  return { format, data: await imageEncoder(image, format, target === "clean").toBuffer() };
}

function imageName(source: string, format: ImageFormat, clean: boolean) {
  const { name, ext } = path.parse(source);
  const originalExtension = format === "jpeg" ? /^\.jpe?g$/i.test(ext) : ext.toLowerCase() === "." + format;
  const suffix = clean && originalExtension ? ext : format === "jpeg" ? ".jpg" : "." + format;
  return name + (clean ? " - clean" : "") + suffix;
}

export async function convertFiles(files: FileSystem, inputs: string[], target: ConversionTarget, authorize: () => void) {
  const result: ConversionResult = { copies: [], errors: [] };
  const groups = target === "pdf" ? [inputs] : inputs.map((source) => [source]);
  for (const sources of groups) {
    authorize();
    const first = sources[0];
    let current = first;
    let warning: string | undefined;
    try {
      const directory = path.dirname(files.expand(first));
      const copy = await saveGeneratedCopy(files, directory, authorize, async () => {
        const stem = path.parse(first).name;
        if (target === "word-pdf") {
          if (!isWordDocument(classify(first, false))) throw new FileError("Choose a Word (.docx) document to convert to PDF.");
          const data = await wordPdf(await readSource(files, first));
          return { name: stem + ".pdf", data, atomic: true };
        }
        if (target === "pdf") {
          const data = await imagePdf(sources, async (source) => {
            authorize();
            current = source;
            if (path.dirname(files.expand(source)) !== directory)
              throw new FileError("Choose images from one folder to combine into a PDF.");
            return (await encodeImage(files, source, "jpeg")).data;
          });
          current = first;
          return { name: stem + ".pdf", data };
        }
        if (target === "docx") {
          if (classify(first, false).kind !== "pdf") throw new FileError("Choose a PDF to convert to Word.");
          const pdf = await readSource(files, first);
          if (!pdf.subarray(0, 1024).includes("%PDF-")) throw new FileError("This file does not contain a PDF.");
          const word = await editableWord(pdf);
          warning = word.warning;
          return { name: stem + ".docx", data: word.data };
        }
        const image = await encodeImage(files, first, target);
        return { name: imageName(first, image.format, target === "clean"), data: image.data };
      });
      result.copies.push({ path: copy.path, sources, warning: copy.warning ?? warning });
    } catch (error) {
      authorize();
      if (error instanceof PdfPageErrors) result.errors.push(...error.failures);
      else result.errors.push({ path: current, message: errorMessage(error) });
    }
  }
  return result;
}
