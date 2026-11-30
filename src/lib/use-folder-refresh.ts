import { useEffect, useRef, useState } from "react";
import type { DirectoryListing } from "../../shared/types";
import { api } from "./api";

const COALESCE_MS = 250;
const REQUEST_TIMEOUT_MS = 15_000;
const fallback = "Automatic refresh is unavailable. Use Refresh or refocus Frost.";

interface Options {
  path: string;
  hidden: boolean;
  enabled: boolean;
  paused: boolean;
  revision: number;
  onStart: () => void;
  onListing: (listing: DirectoryListing, current: () => boolean) => void;
  onError: (message: string) => void;
}

export function useFolderRefresh(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const [id] = useState(() => crypto.randomUUID());
  const [notice, setNotice] = useState("");
  const active = useRef<{
    refresh: (explicit?: boolean) => void;
    resume: () => void;
  } | null>(null);
  const previousRevision = useRef(options.revision);
  const { path, hidden, enabled, revision } = options;

  useEffect(() => {
    if (!enabled || !path) return;
    let closed = false;
    let running = false;
    let pending = false;
    let failed = false;
    let watchReady = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;
    const watch = new AbortController();
    const current = () =>
      !closed && latest.current.enabled &&
      latest.current.path === path && latest.current.hidden === hidden;
    const editing = () => latest.current.paused || !!document.activeElement?.closest(
      "input:not([type=range]),textarea,select,[contenteditable=true]",
    );
    const schedule = () => {
      if (!current() || failed || !pending || running || timer || editing()) return;
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, COALESCE_MS);
    };
    const refresh = (explicit = false) => {
      if (!current()) return;
      if (explicit) failed = false;
      if (failed) return;
      pending = true;
      schedule();
    };
    const load = async () => {
      if (!current() || running || failed || editing()) return;
      pending = false;
      running = true;
      const controller = new AbortController();
      request = controller;
      const startedRevision = latest.current.revision;
      let timedOut = false;
      requestTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, REQUEST_TIMEOUT_MS);
      latest.current.onStart();
      try {
        const data = await api.list(path, hidden, controller.signal);
        if (!current()) return;
        if (editing() || startedRevision !== latest.current.revision) {
          // Do not apply an in-flight response over an editor opened meanwhile.
          // Retain one refresh and read again when editing ends.
          pending = true;
          return;
        }
        latest.current.onListing(data, () =>
          current() && startedRevision === latest.current.revision,
        );
      } catch (error) {
        if (!current() || (controller.signal.aborted && !timedOut)) return;
        if (editing() || startedRevision !== latest.current.revision) {
          pending = true;
          return;
        }
        // A missing directory or unavailable share must not trigger a retry
        // loop. Manual/focus refresh may try once again; navigation opens a new
        // subscription. The last successful listing stays on screen.
        failed = true;
        pending = false;
        watch.abort();
        setNotice(fallback);
        latest.current.onError(timedOut
          ? "This folder did not respond. Use Refresh to try again."
          : (error as Error).message);
      } finally {
        clearTimeout(requestTimer);
        requestTimer = undefined;
        running = false;
        if (current()) schedule();
      }
    };
    const view = { refresh, resume: schedule };
    active.current = view;
    setNotice("");
    const watchTimeout = setTimeout(() => {
      if (!current() || watchReady) return;
      watch.abort();
      setNotice(fallback);
    }, REQUEST_TIMEOUT_MS);
    // Start both independently. The ready event always requests a catch-up
    // listing, even if the first listing is still running, closing the gap.
    void api.watchFolder(id, path, watch.signal, (event) => {
      if (!current() || watch.signal.aborted) return;
      if (event.type === "ready") {
        clearTimeout(watchTimeout);
        watchReady = true;
        refresh();
      } else if (event.type === "changed") {
        refresh();
      } else {
        clearTimeout(watchTimeout);
        setNotice(event.message);
        if (watchReady) refresh();
      }
    }).catch(() => {
      clearTimeout(watchTimeout);
      if (!current() || watch.signal.aborted) return;
      setNotice(fallback);
      if (watchReady) refresh();
    });
    pending = true;
    void load();
    const focus = () => refresh(true);
    const editingEnded = () => queueMicrotask(schedule);
    window.addEventListener("focus", focus);
    document.addEventListener("focusout", editingEnded);
    return () => {
      closed = true;
      pending = false;
      clearTimeout(timer);
      clearTimeout(requestTimer);
      clearTimeout(watchTimeout);
      watch.abort();
      request?.abort();
      if (active.current === view) active.current = null;
      window.removeEventListener("focus", focus);
      document.removeEventListener("focusout", editingEnded);
    };
  }, [id, path, hidden, enabled]);

  useEffect(() => {
    // Removing a focused editor need not dispatch focusout. Check the pending
    // flag after commits too, without creating another refresh request.
    active.current?.resume();
  });
  useEffect(() => {
    if (revision === previousRevision.current) return;
    previousRevision.current = revision;
    active.current?.refresh(true);
  }, [revision]);

  return { notice };
}
