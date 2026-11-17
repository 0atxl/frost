export type ControlAction = "pause" | "resume" | "cancel";
export type ControlState = "active" | "pausing" | "paused" | "canceling";
export class OperationCanceled extends Error {
  constructor() { super("Canceled"); }
}

/** Byte counters are measured by the worker, never estimated by the UI. */
export interface OperationProgress {
  processedBytes: number;
  totalBytes: number | null;
  phase: "queued" | "preparing" | "running";
  source?: string;
  destination?: string;
  /** Rename moves complete whole items without transferring their contents. */
  completedItems?: number;
  totalItems?: number;
  jobId?: string;
  control?: ControlState;
}

export type ProgressListener = (progress: OperationProgress) => void;

export type OperationEvent<T> =
  | { type: "progress"; progress: OperationProgress; measuredAt: number }
  | { type: "result"; result: T }
  | { type: "canceled" }
  | { type: "error"; error: string };
