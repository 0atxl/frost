export type ControlAction = "pause" | "resume" | "cancel";
export type ControlState = "active" | "pausing" | "paused" | "canceling";
export type ConflictChoice = "keep-both" | "skip" | "cancel";
export interface TransferConflict {
  id: string;
  source: string;
  destination: string;
}
export interface ConflictAnswer {
  choice: ConflictChoice;
  applyToRemaining: boolean;
}
export class OperationCanceled extends Error {
  constructor() { super("Canceled"); }
}

/** Transfers measure bytes for the current item and count finished items across the batch. */
export interface OperationProgress {
  processedBytes: number;
  totalBytes: number | null;
  phase: "queued" | "preparing" | "running";
  source?: string;
  destination?: string;
  /** A same-filesystem rename only advances the item count. */
  completedItems?: number;
  totalItems?: number;
  jobId?: string;
  control?: ControlState;
  conflict?: TransferConflict;
  transferStep?: "copying" | "verifying" | "removing";
}

export type ProgressListener = (progress: OperationProgress) => void;

export type OperationEvent<T> =
  | { type: "progress"; progress: OperationProgress; measuredAt: number }
  | { type: "result"; result: T }
  | { type: "completed"; source: string; moved?: boolean }
  | { type: "canceled" }
  | { type: "error"; error: string };
