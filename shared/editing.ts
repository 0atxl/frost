import type { ImageFormat } from "./conversion.js";

export interface Crop {
  left: number;
  top: number;
  width: number;
  height: number;
}
export interface ImageEdit {
  crop: Crop;
  rotation: number;
  width: number;
  format: ImageFormat;
}
export interface PageEdit {
  page: number;
  rotation: number;
}
export type CopyEditorInfo =
  | { kind: "image"; version: string; width: number; height: number; preview: string; format: ImageFormat }
  | { kind: "pdf"; version: string; pages: number };
export type TextSnapshot = { version: string; text: string };
export type TextSaveResult = { saved: true; warning?: string } | { saved: false; current: TextSnapshot };
export const MAX_TEXT_EDIT_BYTES = 1024 * 1024;
export function editableText(file: { kind: string; mime: string }) {
  return file.kind === "text" || file.mime === "text/plain";
}
