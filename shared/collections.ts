import type { FileEntry, OperationResult } from "./types.js";

export const MAX_COLLECTION_LABEL_LENGTH = 100;

export interface CollectionSummary {
  id: string;
  name: string;
  count: number;
}

export type CollectionMetadata =
  | { status: "available"; file: FileEntry }
  | { status: "missing" | "inaccessible" | "unchecked" };

export type CollectionReference = { path: string; name: string; labels: string[] } & (
  CollectionMetadata | { status: "pending" }
);

export interface CollectionDetail extends CollectionSummary {
  references: CollectionReference[];
}

export type CollectionEvent =
  | { type: "detail"; detail: CollectionDetail }
  | { type: "metadata"; path: string; metadata: CollectionMetadata };

export interface CollectionAddResult {
  added: number;
  errors: OperationResult["errors"];
}

export interface CollectionAddOutcome extends CollectionAddResult {
  interruption?: { message: string; unconfirmed: number; notSubmitted: number };
}
