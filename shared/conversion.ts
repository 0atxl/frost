export const imageFormats = ["jpeg", "png", "webp"] as const;
export type ImageFormat = typeof imageFormats[number];
export type ConversionTarget = ImageFormat | "clean" | "pdf" | "docx";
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
