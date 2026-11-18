export type FolderWatchEvent =
  | { type: "ready" }
  | { type: "changed" }
  | { type: "unavailable"; message: string };
