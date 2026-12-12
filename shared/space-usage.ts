import type { FileKind } from "./types.js";

export interface UsageItem {
  name: string;
  kind: FileKind;
  size: number;
  /** Absolute path for results that can come from multiple folders. */
  path?: string;
  readOnly?: boolean;
  excluded?: boolean;
  isSymlink?: boolean;
  deletionIdentity?: string;
}

export interface UsageType {
  kind: FileKind;
  size: number;
  count: number;
}

export interface UsageOverview {
  largest: UsageItem[];
  types: UsageType[];
  fileCount: number;
  counted: number;
  excluded: number;
  capacity?: number;
  free?: number;
  branch?: string;
}

export interface UsageCursor {
  name: string;
  size: number;
  direction: "before" | "after";
}

export interface UsageFolder {
  path: string;
  items: UsageItem[];
  /** Fixed chart sample independent of the current list cursor. */
  leaders?: (UsageItem & { breakdown?: Pick<UsageItem, "name" | "size">[] })[];
  overview?: UsageOverview;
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
