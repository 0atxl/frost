import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { OperationCanceled, type ConflictAnswer, type ControlAction, type OperationEvent, type OperationProgress, type ProgressListener } from "../shared/progress.js";
import type { AppLock } from "./auth.js";
import { errorMessage, FileError } from "./filesystem.js";
import { OperationControl } from "./operation-control.js";

export class OperationJobs {
  private jobs = new Map<string, { owner: string; control: OperationControl }>();

  answer(id: string, owner: string, conflict: string, answer: ConflictAnswer) {
    const job = this.jobs.get(id);
    if (!job || job.owner !== owner || !job.control.answerConflict(conflict, answer))
      throw new FileError("This conflict is no longer waiting for an answer.", 409);
  }

  command(id: string, owner: string, action: ControlAction) {
    const job = this.jobs.get(id);
    if (!job || job.owner !== owner) throw new FileError("This operation is no longer available.", 404);
    job.control.command(action);
  }

  async stream<T>(
    res: ServerResponse, lock: AppLock, cookie: string,
    run: (report: ProgressListener, control: OperationControl) => Promise<T>,
    interactiveTransfer = false,
  ) {
    if (res.destroyed) return;
    const jobId = randomUUID();
    const control = new OperationControl();
    this.jobs.set(jobId, { owner: cookie, control });
    let latest: OperationProgress = { processedBytes: 0, totalBytes: null, phase: "queued" };
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    });
    const send = (event: OperationEvent<T>) => {
      if (lock.get(cookie) && !res.destroyed && !res.writableEnded)
        res.write(JSON.stringify(event) + "\n");
    };
    const sample = () => {
      if (!res.writableNeedDrain) send({
        type: "progress", progress: { ...latest, jobId, control: control.state, conflict: control.conflict },
        measuredAt: performance.timeOrigin + performance.now(),
      });
    };
    const timer = setInterval(sample, 250);
    const stop = () => {
      // An unattended pause must not hold the filesystem queue forever.
      this.jobs.delete(jobId);
      if (interactiveTransfer || control.state === "paused" || control.state === "pausing") control.command("cancel");
      clearInterval(timer);
      lock.streams.delete(stop);
      res.destroy();
    };
    lock.streams.set(stop, cookie);
    res.once("close", stop);
    if (interactiveTransfer) control.completed = (source, moved) => send({ type: "completed", source, moved });
    try {
      sample();
      const result = await run((progress) => { latest = progress; }, control);
      sample();
      send({ type: "result", result });
    } catch (error) {
      sample();
      send(error instanceof OperationCanceled ? { type: "canceled" } : { type: "error", error: errorMessage(error) });
    } finally {
      this.jobs.delete(jobId);
      clearInterval(timer);
      lock.streams.delete(stop);
      res.off("close", stop);
      res.end();
    }
  }
}
