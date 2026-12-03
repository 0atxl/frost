import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type { LockStatus } from "../../shared/types";
import { api } from "../lib/api";
import { readStorage } from "../lib/utils";
import { clearThumbnailCache } from "../lib/thumbnail-cache";
import { toast } from "./ui/notifications";
import type { DraftMemory } from "./file-editor";
import { App } from "../App";
import { MediaPlayerProvider } from "./miniplayer";

export function AppLock() {
  const draftMemory = useRef<DraftMemory["current"]>(null);
  const [status, setStatus] = useState<LockStatus | null>(null);
  const [key, setKey] = useState("");
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [busy, setBusy] = useState(false);
  const requestNumber = useRef(0);
  const appliedStatus = useRef(0);
  const channel = useRef<BroadcastChannel | null>(null);
  const dots = useRef<HTMLDivElement>(null);
  const cursorFrame = useRef(0);
  const cursor = useRef({ x: 0, y: 0 });
  const [recovery, setRecovery] = useState(false);
  useEffect(() => {
    if (status?.unlocked || !draftMemory.current) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [status?.unlocked, draftMemory]);
  useEffect(() => () => cancelAnimationFrame(cursorFrame.current), []);
  useEffect(() => {
    if (status?.unlocked) {
      setRecovery(false);
      return;
    }
    const shortcut = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        if (!event.repeat) setRecovery((open) => !open);
      } else if (event.key === "Escape") {
        setRecovery(false);
      }
    };
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, [status?.unlocked]);
  const sync = useCallback(async () => {
    const request = ++requestNumber.current;
    try {
      const next = await api.lockStatus();
      if (request < appliedStatus.current) return;
      appliedStatus.current = request;
      setStatus((old) =>
        old &&
        old.unlocked === next.unlocked &&
        old.setupRequired === next.setupRequired &&
        old.idleMinutes === next.idleMinutes
          ? old
          : next,
      );
      setConnectionError("");
      if (!next.unlocked) {
        clearThumbnailCache();
        toast.dismiss();
        document.title = "Frost";
      }
    } catch {
      if (request < appliedStatus.current) return;
      appliedStatus.current = request;
      clearThumbnailCache();
      toast.dismiss();
      document.title = "Frost";
      setConnectionError(
        "Cannot connect to Frost. Check that the local server is running.",
      );
      setStatus((old) => (old?.unlocked ? { ...old, unlocked: false } : old));
    }
  }, []);
  useEffect(() => {
    void sync();
    const timer = window.setInterval(sync, 5000);
    const locked = () => {
      appliedStatus.current = ++requestNumber.current;
      clearThumbnailCache();
      toast.dismiss();
      document.title = "Frost";
      setStatus((old) => old && { ...old, unlocked: false });
    };
    channel.current = new BroadcastChannel("frost:access");
    channel.current.onmessage = (event) => {
      if (event.data === "locked") locked();
      else void sync();
    };
    window.addEventListener("frost:locked", locked);
    window.addEventListener("focus", sync);
    return () => {
      appliedStatus.current = ++requestNumber.current;
      clearInterval(timer);
      channel.current?.close();
      clearThumbnailCache();
      window.removeEventListener("frost:locked", locked);
      window.removeEventListener("focus", sync);
    };
  }, [sync]);
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const theme = readStorage<string>("frost:theme", "system");
      document.documentElement.dataset.theme =
        theme === "system" ? (media.matches ? "dark" : "light") : theme;
    };
    apply();
    media.addEventListener("change", apply);
    window.addEventListener("storage", apply);
    return () => {
      media.removeEventListener("change", apply);
      window.removeEventListener("storage", apply);
    };
  }, []);
  useEffect(() => {
    if (!status?.unlocked) return;
    let last = 0;
    const activity = () => {
      if (Date.now() - last < 15_000) return;
      last = Date.now();
      void api.activity().catch(() => void sync());
    };
    for (const event of ["pointerdown", "pointermove", "keydown", "wheel"])
      window.addEventListener(event, activity, { passive: true });
    return () => {
      for (const event of ["pointerdown", "pointermove", "keydown", "wheel"])
        window.removeEventListener(event, activity);
    };
  }, [status?.unlocked, sync]);
  async function unlock(event: FormEvent) {
    event.preventDefault();
    if (busy || !status) return;
    setError("");
    if (status.setupRequired && confirmation === null) {
      if (key.length < 4) {
        setError("Use at least 4 characters.");
        return;
      }
      setConfirmation(key);
      setKey("");
      return;
    }
    if (status.setupRequired && key !== confirmation) {
      setError("Keys did not match. Try again.");
      setConfirmation(null);
      setKey("");
      return;
    }
    setBusy(true);
    try {
      await api.unlock(key, status.setupRequired);
      setKey("");
      setConfirmation(null);
      await sync();
      channel.current?.postMessage("unlocked");
    } catch (error) {
      setError((error as Error).message);
      setKey("");
    } finally {
      setBusy(false);
    }
  }
  async function lock() {
    try {
      await api.lock();
      appliedStatus.current = ++requestNumber.current;
      clearThumbnailCache();
      toast.dismiss();
      document.title = "Frost";
      setStatus((old) => old && { ...old, unlocked: false });
      channel.current?.postMessage("locked");
    } catch (error) {
      toast.error((error as Error).message);
    }
  }
  if (status?.unlocked)
    return (
      <MediaPlayerProvider>
        <App
          draftMemory={draftMemory}
          onLock={lock}
          idleMinutes={status.idleMinutes}
          onIdleChange={async (minutes) => {
            try {
              await api.lockSettings(minutes);
              await sync();
              channel.current?.postMessage("settings");
            } catch (error) {
              toast.error((error as Error).message);
            }
          }}
        />
      </MediaPlayerProvider>
    );
  return (
    <div
      className="lock-screen"
      onPointerMove={(event) => {
        cursor.current = { x: event.clientX, y: event.clientY };
        if (cursorFrame.current) return;
        cursorFrame.current = requestAnimationFrame(() => {
          cursorFrame.current = 0;
          if (!dots.current) return;
          const x = cursor.current.x - 104,
            y = cursor.current.y - 104;
          dots.current.style.transform = `translate3d(${x}px, ${y}px, 0)`;
          dots.current.style.backgroundPosition = `${-x % 24}px ${-y % 24}px`;
          dots.current.style.opacity = "var(--lock-dot-opacity)";
        });
      }}
      onPointerLeave={() => {
        cancelAnimationFrame(cursorFrame.current);
        cursorFrame.current = 0;
        if (dots.current) dots.current.style.opacity = "0";
      }}
    >
      <div className="lock-dots" ref={dots} aria-hidden="true" />
      <form
        className="lock-form"
        onSubmit={unlock}
        aria-label={
          status?.setupRequired ? "Create Frost access key" : "Unlock Frost"
        }
      >
        <label className="sr-only" htmlFor="access-key">
          {status?.setupRequired
            ? confirmation === null
              ? "Create an access key, at least 4 characters"
              : "Confirm your access key"
            : "Access key. Press Enter to unlock."}
        </label>
        <input
          id="access-key"
          type="password"
          maxLength={1024}
          autoFocus
          autoComplete={
            status?.setupRequired ? "new-password" : "current-password"
          }
          value={key}
          onChange={(event) => setKey(event.target.value)}
          readOnly={busy || !status}
          aria-busy={busy}
          aria-invalid={!!error}
          aria-describedby={
            error || connectionError
              ? "lock-error"
              : recovery
                ? "lock-recovery"
                : status?.setupRequired
                  ? "lock-setup"
                  : undefined
          }
        />
        <div className="lock-support">
          {(error || connectionError) && (
            <p id="lock-error" role="alert">
              {error || connectionError}
            </p>
          )}
          {status?.setupRequired && !error && !connectionError && !recovery && (
            <p id="lock-setup" role="status">
              {confirmation === null
                ? "Create a key, then press Enter."
                : "Enter the key again to confirm."}
            </p>
          )}
          {recovery && (
            <p className="lock-recovery" id="lock-recovery" role="status">
              Stop Frost, remove only <code>access.json</code> from its data
              folder, then restart to create a new key. The default location is{" "}
              <code>.frost-data/access.json</code> in the Frost project. Your
              files and Trash are kept.
            </p>
          )}
        </div>
      </form>
    </div>
  );
}
