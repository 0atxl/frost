import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Check, ChevronDown, CircleAlert, Pause, Play } from "lucide-react";
import type { Activity, Operations } from "../lib/operations";
import type { ConflictChoice, TransferConflict } from "../../shared/progress";
import { toast } from "./ui/notifications";
import { api } from "../lib/api";
import { formatSize, shortenPath } from "../lib/utils";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

const SpeedChart = lazy(() => import("./operation-speed-chart"));
const verbs = {
  copy: ["Copying", "Copy complete", "Copy failed", "Copy partially complete"],
  move: ["Moving", "Move complete", "Move failed", "Move partially complete"],
  compress: ["Compressing", "ZIP created", "Compression failed", "Compression partially complete"],
  extract: ["Extracting", "Extraction complete", "Extraction failed", "Extraction partially complete"],
};
function percentage(item: Activity) {
  if (item.status === "success") return 100;
  const { processedBytes, totalBytes, completedItems, totalItems } = item.progress;
  const renaming = item.kind === "move" && !item.progress.transferStep;
  const done = renaming ? completedItems ?? 0 : processedBytes;
  const total = renaming ? totalItems : totalBytes;
  return total ? Math.min(99, Math.floor(done / total * 100)) : null;
}
function work(item: Activity) {
  return `${formatSize(item.progress.processedBytes)} ${item.kind === "extract" ? "written" : item.kind === "compress" ? "processed" : "copied"}`;
}
function controlState(item: Activity) {
  if (item.pending === "cancel") return "canceling";
  if (item.pending === "pause") return "pausing";
  return item.progress.control ?? "active";
}
function label(item: Activity) {
  if (item.status === "canceled") return "Canceled";
  const names = verbs[item.kind];
  if (item.status !== "running") return names[item.status === "success" ? 1 : item.status === "error" ? 2 : 3];
  const control = controlState(item);
  const step = item.progress.transferStep;
  const verb = control === "paused" ? "Paused" : control === "pausing" ? "Pausing…" :
    control === "canceling" ? "Canceling…" : step === "verifying" ? "Verifying copy" :
    step === "removing" ? "Removing source" : names[0];
  if (step === "verifying" || step === "removing") return verb;
  const percent = percentage(item);
  return percent === null ? verb : `${verb} · ${percent}%`;
}
function hasDetails(item: Activity) {
  return item.errors.length > 0 || item.partialPaths.length > 0;
}
const basename = (path: string) => path.split("/").filter(Boolean).pop() || "/";
const parent = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
function current(items: Activity[]) {
  let latest: Activity | undefined;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (!item.revealed) continue;
    if (item.status === "running") return item;
    latest ??= item;
  }
  return latest;
}

export function OperationStatus({ operations, inspector }: { operations: Operations; inspector: boolean }) {
  const state = useSyncExternalStore(operations.subscribe, operations.getSnapshot);
  const item = current(state.items);
  if (!item) return null;
  const open = inspector ? state.expanded : state.floating;
  return (
    <button
      className="operation-status"
      aria-expanded={open}
      aria-controls={open ? "operation-activity" : undefined}
      onClick={() => operations.toggle(inspector)}
      title={open ? "Collapse activity" : "Show activity"}
    >
      {item.status === "error" || item.status === "partial" ? <CircleAlert size={12} /> : null}
      <span>{open ? "Activity" : label(item)}</span>
      <ChevronDown size={12} />
    </button>
  );
}

export function OperationActivity({ operations, floating = false, theme, home }: {
  operations: Operations;
  floating?: boolean;
  theme: "dark" | "light";
  home: string;
}) {
  const state = useSyncExternalStore(operations.subscribe, operations.getSnapshot);
  const item = current(state.items);
  const panel = useRef<HTMLElement>(null);
  const shown = !!item && state.expanded && (!floating || state.floating);
  useEffect(() => {
    if (shown && floating) panel.current?.focus();
  }, [shown, floating]);
  if (!item || !state.expanded || (floating && !state.floating)) return null;
  const percent = percentage(item);
  const source = item.progress.source || item.sources[0];
  const destination = item.progress.destination || item.destination;
  const sourceDir = parent(item.kind === "compress" ? item.sources[0] : source);
  const destDir = destination === item.destination ? destination : parent(destination);
  const multipleFolders = item.kind === "compress" && item.sources.some((path) => parent(path) !== sourceDir);
  const from = multipleFolders ? "Multiple folders" : basename(sourceDir);
  const filename = item.sources.length > 1 && (item.kind === "compress" || !item.progress.source)
    ? `${item.sources.length} items` : basename(source);
  const control = controlState(item);
  const live = item.status === "running";
  const showControls = live && !!item.progress.jobId;
  const showBytes = item.kind !== "move" || !!item.progress.transferStep;
  const paused = control === "paused";
  const tone = item.status === "error" || item.status === "partial" ? "error" :
    item.status === "canceled" || (live && control === "canceling") ? "neutral" :
    live && paused ? "paused" : "running";
  const retained = state.items.filter(hasDetails).length;
  const collapse = () => {
    const restoreFocus = panel.current?.contains(document.activeElement);
    operations.collapse();
    if (restoreFocus) document.querySelector<HTMLButtonElement>(".operation-status")?.focus();
  };
  return (
    <section
      ref={panel}
      tabIndex={-1}
      id="operation-activity"
      className={`operation-activity${floating ? " operation-floating" : ""}`}
      aria-label="Operation activity"
      data-tone={tone}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          collapse();
        }
      }}
    >
      <div className="operation-heading">
        <strong>{label(item)}</strong>
        <div className="operation-actions">
          {showControls && <>
            <button type="button" onClick={() => void operations.command(item.id, paused ? "resume" : "pause")}
              disabled={!!item.pending || control === "pausing" || control === "canceling" || item.progress.phase === "queued"}
              aria-label={paused ? "Resume operation" : "Pause operation"} title={paused ? "Resume" : "Pause"}>
              {paused ? <Play size={13} /> : <Pause size={13} />}
            </button>
            <button type="button" onClick={() => void operations.command(item.id, "cancel")}
              disabled={control === "canceling"}>Cancel</button>
          </>}
          <button onClick={collapse} aria-label="Collapse activity" title="Collapse activity"><ChevronDown size={14} /></button>
        </div>
      </div>
      <div className="operation-route" tabIndex={0} title={`${multipleFolders ? from : shortenPath(source, home)}
→ ${shortenPath(destination, home)}`}>
        <span className="operation-filename">{filename}</span>
        <span>{!multipleFolders && sourceDir === destDir ? `In ${from}` : `${from} → ${basename(destDir)}`}</span>
      </div>
      <div className="operation-chart" role="progressbar" aria-label={verbs[item.kind][0]}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}
        aria-valuetext={percent === null ? (showBytes ? work(item) : "Renaming items") : `${percent}%`}>
        {percent !== null && <div className="operation-fill" style={{ width: `${percent}%` }} />}
        {showBytes && item.points.length >= 2 && <div className="operation-line" aria-hidden="true">
          <Suspense fallback={null}>
            <SpeedChart points={item.points} speed={item.speed} theme={theme} tone={tone}
              paused={!live || control !== "active"} />
          </Suspense>
        </div>}
      </div>
      <div className="operation-measurements">
        <span>{!showBytes
          ? `${item.completed.length || item.progress.completedItems || 0} of ${item.sources.length} items completed`
          : `${work(item)}${item.progress.totalBytes !== null ? ` of ${formatSize(item.progress.totalBytes)}` : ""}`}</span>
        {showBytes && live && control === "active" && item.samples.length >= 2 &&
          <span>{formatSize(Math.round(item.speed))}/s</span>}
      </div>
      <div className="operation-result" role="status">
        {live && showBytes && item.progress.totalItems !== undefined && item.progress.totalItems > 1 &&
          <span>{item.progress.completedItems} of {item.progress.totalItems} items completed</span>}
        {live && item.controlError && <span role="alert">{item.controlError}</span>}
        {item.status === "success" ? <><Check size={12} /><span>{item.message}</span></> : null}
        {item.status === "error" || item.status === "partial"
          ? <><CircleAlert size={12} /><span>{item.message}</span></>
          : item.status === "running" && item.progress.phase !== "running" ? <span>{item.progress.phase === "queued" ? "Waiting for earlier operations" : "Preparing"}</span> : null}
        {item.status === "canceled" && <span>{item.message}</span>}
        {retained > 0 && (
          <button className="operation-details-button" onClick={() => operations.showDetails(true)}>
            Details{retained > 1 ? ` · ${retained}` : ""}
          </button>
        )}
      </div>
    </section>
  );
}

export function OperationDetails({ operations }: { operations: Operations }) {
  const state = useSyncExternalStore(operations.subscribe, operations.getSnapshot);
  const results = state.items.filter(hasDetails);
  return (
    <Dialog open={state.details} onOpenChange={operations.showDetails}>
      <DialogContent className="operation-details">
        <DialogTitle>Operation details</DialogTitle>
        <DialogDescription>Review completed items, errors, and any remaining output before retrying.</DialogDescription>
        <div className="operation-details-list">
          {results.map((item) => (
            <section key={item.id}>
              <h3>{label(item)}</h3>
              <p>{item.message}</p>
              <p>Destination: <code>{item.progress.destination || item.destination}</code></p>
              {item.kind !== "move" && <p>{work(item)}</p>}
              {item.completed.length > 0 && <>
                <p>{item.completed.length} completed:</p>
                <ul>{item.completed.map((path) => <li key={path}><code>{path}</code></li>)}</ul>
              </>}
              <ul>
                {item.errors.map((error, index) => <li key={index}><code>{error.path}</code><p>{error.message}</p></li>)}
              </ul>
              {item.partialPaths.length > 0 && <>
                <p>Partial contents may remain in:</p>
                <ul>{item.partialPaths.map((path) => <li key={path}><code>{path}</code>
                  <Button size="sm" onClick={async () => {
                    try { await navigator.clipboard.writeText(path); toast.success("Recovery path copied"); }
                    catch { toast.error("Select the recovery path to copy it manually."); }
                  }}>Copy path</Button></li>)}</ul>
              </>}
              <Button size="sm" variant="outline" onClick={() => operations.dismiss(item.id)}>Dismiss result</Button>
            </section>
          ))}
          {!results.length && <p>No unresolved results.</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function TransferConflictDialog({ operations }: { operations: Operations }) {
  const { items } = useSyncExternalStore(operations.subscribe, operations.getSnapshot);
  const item = items.find((item) => item.status === "running" && item.progress.conflict);
  const conflict = item?.progress.conflict;
  const job = item?.progress.jobId;
  return conflict && job
    ? <ConflictPrompt key={conflict.id} job={job} conflict={conflict} />
    : null;
}

function ConflictPrompt({ job, conflict }: { job: string; conflict: TransferConflict }) {
  const [apply, setApply] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  async function choose(choice: ConflictChoice) {
    if (sending) return;
    setSending(true);
    setError("");
    try {
      await api.answerConflict(job, conflict.id, { choice, applyToRemaining: apply });
      // The stream acknowledges this decision by clearing or replacing the prompt.
    } catch (error) {
      setError((error as Error).message);
      setSending(false);
    }
  }
  return (
    <Dialog open>
      <DialogContent className="transfer-conflict" showCloseButton={false}
        onEscapeKeyDown={(event) => { event.preventDefault(); void choose("cancel"); }}
        onPointerDownOutside={(event) => event.preventDefault()}>
        <DialogTitle>“{basename(conflict.destination)}” already exists</DialogTitle>
        <DialogDescription>
          {conflict.source === conflict.destination
            ? "Keep Both creates a numbered copy beside the original."
            : `Keep Both gives the incoming item a numbered name in ${parent(conflict.destination)}.`}
        </DialogDescription>
        <p>Incoming item <code>{conflict.source}</code></p>
        <label>
          <input type="checkbox" checked={apply} disabled={sending}
            onChange={(event) => setApply(event.target.checked)} /> Apply to later conflicts in this batch
        </label>
        {error && <p role="alert" className="form-error">{error}</p>}
        <div className="dialog-actions">
          <Button variant="outline" disabled={sending} onClick={() => void choose("cancel")}>Cancel remaining</Button>
          <Button variant="outline" disabled={sending} onClick={() => void choose("skip")}>Skip</Button>
          <Button disabled={sending} onClick={() => void choose("keep-both")}>Keep Both</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
