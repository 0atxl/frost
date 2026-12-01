export const imageFormats = ["jpeg", "png", "webp"] as const;
export type ImageFormat = typeof imageFormats[number];
export const pdfImageFormats = ["png", "jpeg"] as const;
export type PdfImageFormat = typeof pdfImageFormats[number];
export const pdfImageResolutions = [72, 150, 300] as const;
export const MAX_CONVERSION_SOURCE_BYTES = 100 * 1024 * 1024;
export const MAX_PDF_PAGE_PIXELS = 24_000_000;
// A rendered page travels as lossless PNG before final encoding.
export const MAX_PDF_PAGE_BYTES = 96 * 1024 * 1024;
export interface PdfPageImageRequest {
  path: string;
  version: string;
  page: number;
  format: PdfImageFormat;
  dpi: number;
}
export type ConversionTarget = ImageFormat | "clean" | "pdf" | "docx" | "word-pdf";
export function isWordDocument(file: { kind: string; extension: string }) {
  return file.kind !== "folder" && file.extension === "docx";
}
export interface ConversionRequest {
  paths: string[];
  target: ConversionTarget;
}

export function isImageFormat(value: unknown): value is ImageFormat {
  return value === "jpeg" || value === "png" || value === "webp";
}

export interface ConversionResult {
  copies: { path: string; sources: string[]; warning?: string }[];
  errors: { path: string; message: string }[];
}
