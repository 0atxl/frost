import type { FileEntry, FileKind, OperationResult } from "./types.js";

export const MAX_COLLECTION_LABEL_LENGTH = 100;
export const COLLECTION_FILTER_KINDS = {
  pdf: "PDFs",
  image: "Images",
  video: "Videos",
  audio: "Audio",
  text: "Text",
  code: "Code",
  archive: "Archives",
  unknown: "Other files",
} satisfies Record<Exclude<FileKind, "folder">, string>;

export interface CollectionFilterSettings {
  name: string;
  folders: string[];
  includeSubfolders?: boolean;
  kind?: keyof typeof COLLECTION_FILTER_KINDS;
  modifiedWithinDays?: number;
  label?: string;
}

export interface SavedCollectionFilter extends CollectionFilterSettings {
  id: string;
}

export interface CollectionSummary {
  id: string;
  name: string;
  count: number;
}

export interface CollectionCatalog {
  items: CollectionSummary[];
  filters: SavedCollectionFilter[];
  labels: string[];
}

export type CollectionMetadata =
  | { status: "available"; file: FileEntry }
  | { status: "missing" | "inaccessible" | "unchecked" };

export type CollectionReference = { path: string; name: string; labels: string[] } & (
  CollectionMetadata | { status: "pending" }
);

export type CollectionMatch = Extract<CollectionReference, { status: "available" }>;

export interface CollectionFolderError {
  path: string;
  message: string;
}

export interface CollectionDetail extends CollectionSummary {
  references: CollectionReference[];
}

export type CollectionEvent =
  | { type: "detail"; detail: CollectionDetail }
  | { type: "metadata"; path: string; metadata: CollectionMetadata };

export type CollectionFilterEvent =
  | { type: "matches"; entries: CollectionMatch[] }
  | { type: "folder-error"; folder: CollectionFolderError };

export interface CollectionAddResult {
  added: number;
  errors: OperationResult["errors"];
}

export interface CollectionAddOutcome extends CollectionAddResult {
  interruption?: { message: string; unconfirmed: string[]; notSubmitted: string[] };
}
