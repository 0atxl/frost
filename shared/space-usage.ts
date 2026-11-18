import type { FileKind } from "./types.js";

export interface UsageItem {
  name: string;
  kind: FileKind;
  size: number;
  excluded?: boolean;
  isSymlink?: boolean;
  deletionIdentity?: string;
}

export interface UsageCursor {
  name: string;
  size: number;
  direction: "before" | "after";
}

export interface UsageFolder {
  path: string;
  items: UsageItem[];
  size: number;
  skipped: number;
  linkLimit?: boolean;
  start: number;
  count: number;
}

export type UsageEvent =
  | { type: "progress"; scanned: number }
  | { type: "partial"; scanned: number; folder: UsageFolder }
  | { type: "folder"; folder: UsageFolder }
  | { type: "error"; error: string };
