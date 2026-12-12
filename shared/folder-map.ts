import type { FileKind } from "./types.js";

export interface BranchItem {
  name: string;
  path: string;
  kind: FileKind;
  size?: number;
  deletionIdentity?: string;
  isSymlink?: boolean;
  excluded?: boolean;
}

export interface FolderBranch {
  path: string;
  items: BranchItem[];
  more: boolean;
  inspectionLimit?: boolean;
  skipped: number;
}

export const branchPageSize = 24;
export const maxBranchItems = 240;
