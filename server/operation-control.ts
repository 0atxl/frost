import { OperationCanceled, type ControlAction, type ControlState } from "../shared/progress.js";

/** Pause only takes effect when the worker reaches a safe boundary. */
export class OperationControl {
  state: ControlState = "active";
  readonly cancellation = new AbortController();
  private wake?: () => void;
  private waiting?: Promise<void>;
  workerCommand?: (action: ControlAction) => void;

  command(action: ControlAction) {
    if (this.state === "canceling") return;
    if (action === "pause" && this.state !== "active") return;
    this.state = action === "cancel" ? "canceling" : action === "pause" ? "pausing" : "active";
    if (action === "cancel") this.cancellation.abort();
    this.workerCommand?.(action);
    if (action !== "pause") {
      this.wake?.();
      this.waiting = undefined;
      this.wake = undefined;
    }
  }

  acknowledgePause() {
    if (this.state === "pausing") this.state = "paused";
  }

  async checkpoint() {
    while (this.state === "pausing" || this.state === "paused") {
      this.acknowledgePause();
      this.waiting ??= new Promise<void>((resolve) => { this.wake = resolve; });
      await this.waiting;
    }
    if (this.cancellation.signal.aborted) throw new OperationCanceled();
  }
}
