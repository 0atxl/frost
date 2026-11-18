import { OperationCanceled, type ControlAction, type OperationProgress } from "../../shared/progress";
import type { OperationResult } from "../../shared/types";
import { api, type OnProgress } from "./api";

export type OperationKind = "copy" | "move" | "compress" | "extract";
export interface Activity {
  id: number;
  kind: OperationKind;
  sources: string[];
  destination: string;
  progress: OperationProgress;
  status: "running" | "success" | "partial" | "error" | "canceled";
  pending?: ControlAction;
  controlError?: string;
  revealed: boolean;
  message: string;
  errors: { path: string; message: string }[];
  completed: string[];
  partialPaths: string[];
  speed: number;
  points: { time: number; value: number }[];
  samples: { at: number; bytes: number }[];
}
interface ActivityState {
  items: Activity[];
  expanded: boolean;
  floating: boolean;
  details: boolean;
}

/** App-owned state. Only the small activity views subscribe to byte updates. */
export class Operations {
  private state: ActivityState = { items: [], expanded: true, floating: false, details: false };
  private listeners = new Set<() => void>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private sequence = 0;
  private disposed = false;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = () => this.state;
  private set(patch: Partial<ActivityState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
  private update(id: number, change: (activity: Activity) => Activity) {
    this.set({ items: this.state.items.map((item) => item.id === id ? change(item) : item) });
  }
  private later(callback: () => void, delay: number) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.disposed) callback();
    }, delay);
    this.timers.add(timer);
    return timer;
  }
  start(kind: OperationKind, sources: string[], destination: string) {
    const id = ++this.sequence;
    this.set({
      items: [...this.state.items, {
        id, kind, sources, destination,
        progress: { processedBytes: 0, totalBytes: null, phase: "queued" },
        status: "running", revealed: false, message: "", errors: [], completed: [], partialPaths: [],
        speed: 0, points: [], samples: [],
      }],
    });
    const reveal = this.later(() => {
      this.update(id, (item) => ({ ...item, revealed: true }));
      this.set({ expanded: true });
    }, 500);
    const onProgress: OnProgress = (progress, measuredAt) => {
      this.update(id, (item) => {
        if (item.status !== "running") return item;
        const control = progress.control ?? "active";
        const acknowledged = (item.pending === "pause" && (control === "pausing" || control === "paused")) ||
          (item.pending === "resume" && control === "active") || (item.pending === "cancel" && control === "canceling");
        const pending = acknowledged ? undefined : item.pending;
        if ((item.kind === "move" && progress.transferStep !== "copying") || progress.phase !== "running" || control !== "active" || progress.conflict) {
          return { ...item, progress, pending, samples: [] };
        }
        const sameSource = item.progress.source === progress.source;
        const samples = [...(sameSource ? item.samples.filter((s) => s.at >= measuredAt - 2000) : []),
          { at: measuredAt, bytes: progress.processedBytes }];
        const first = samples[0];
        const elapsed = (measuredAt - first.at) / 1000;
        const speed = elapsed > 0 ? Math.max(0, progress.processedBytes - first.bytes) / elapsed : 0;
        const time = measuredAt / 1000;
        return {
          ...item, progress, pending, speed, samples,
          points: elapsed > 0
            ? [...item.points.filter((point) => point.time >= time - 20), { time, value: speed }].slice(-90)
            : sameSource ? item.points : [],
        };
      });
    };
    const finish = (message: string, result?: OperationResult) => {
      const item = this.state.items.find((entry) => entry.id === id);
      if (!item || this.disposed) return true;
      clearTimeout(reveal);
      this.timers.delete(reveal);
      const errors = result?.errors ?? [];
      if (errors.length || result?.canceled) {
        const status = result?.canceled ? "canceled" : result?.completed.length ? "partial" : "error";
        this.update(id, (old) => ({
          ...old, revealed: true, pending: undefined, status,
          message, errors, completed: result?.completed.length ? result.completed : old.completed, partialPaths: result?.partialPaths ?? [],
        }));
        if (status === "canceled" && !errors.length && !result?.partialPaths?.length)
          this.later(() => this.dismiss(id), 5000);
        return true;
      }
      if (!item.revealed) {
        this.set({ items: this.state.items.filter((entry) => entry.id !== id) });
        return false;
      }
      this.update(id, (old) => ({ ...old, status: "success", pending: undefined, message }));
      this.later(() => this.dismiss(id), 3500);
      return true;
    };
    return {
      onProgress,
      onCompleted: (source: string) => this.update(id, (item) => ({ ...item, completed: [...item.completed, source] })),
      finish,
      fail: (error: unknown) => error instanceof OperationCanceled ?
        finish("Canceled", { completed: [], errors: [], canceled: true }) :
        finish(error instanceof Error ? error.message : String(error), {
        completed: [],
        errors: [{ path: sources.join("\n"), message: error instanceof Error ? error.message : String(error) }],
      }),
    };
  }
  async command(id: number, action: ControlAction) {
    const item = this.state.items.find((entry) => entry.id === id);
    if (!item?.progress.jobId || item.status !== "running") return;
    this.update(id, (old) => ({ ...old, pending: action, controlError: undefined }));
    try {
      await api.controlOperation(item.progress.jobId, action);
    } catch (error) {
      this.update(id, (old) => old.pending !== action || old.status !== "running" ? old : ({
        ...old, pending: undefined, controlError: error instanceof Error ? error.message : "Control unavailable.",
      }));
    }
  }
  toggle(inspector: boolean) {
    this.set(inspector
      ? { expanded: !this.state.expanded }
      : { floating: !this.state.floating, expanded: true });
  }
  collapse = () => this.set({ expanded: false, floating: false });
  showDetails = (details: boolean) => this.set({ details });
  dismiss = (id: number) => {
    // Dismissing a result is distinct from stopping the worker.
    this.set({ items: this.state.items.filter((item) => item.id !== id || item.status === "running") });
  };
  dispose = () => {
    this.disposed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.listeners.clear();
  };
  // React Strict Mode replays effect setup after cleanup in development.
  activate = () => { this.disposed = false; };
}
