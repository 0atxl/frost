import { useCallback, useEffect, useRef, useState } from "react";
import type { UsageCursor, UsageFolder } from "../../shared/space-usage";
import { api } from "./api";

export interface UsageView {
  root: string;
  path: string;
  scanned: number;
  scanning: boolean;
  folder?: UsageFolder;
  error?: string;
}

interface Session {
  id: string;
  root: string;
  lifetime: AbortController;
  request?: AbortController;
  cached: Map<string, UsageFolder>;
  ready: boolean;
  revision: number;
}

export function useSpaceUsage() {
  const session = useRef<Session | null>(null);
  const [view, setView] = useState<UsageView | null>(null);

  const release = useCallback(() => {
    const old = session.current;
    session.current = null;
    old?.lifetime.abort();
    old?.request?.abort();
    old?.cached.clear();
  }, []);
  useEffect(() => release, [release]);
  const close = useCallback(() => {
    release();
    setView(null);
  }, [release]);

  const read = useCallback(
    (s: Session, path: string, start: boolean, cursor?: UsageCursor) => {
      s.request?.abort();
      const controller = start ? s.lifetime : new AbortController();
      s.request = start ? undefined : controller;
      const revision = ++s.revision;
      const cached = !cursor && s.cached.get(path);
      setView({
        root: s.root,
        path,
        scanned: 0,
        scanning: !cached,
        folder: cached || undefined,
      });
      if (cached) return;
      const signal = controller.signal;
      const current = () =>
        !signal.aborted && s === session.current && revision === s.revision;
      void api
        .spaceUsage({ id: s.id, path, start, cursor }, signal, (event) => {
          if (!current()) return;
          if (event.type === "folder") {
            if (start) s.ready = true;
            if (!cursor) {
              // Keep at most four first pages for breadcrumb navigation.
              if (s.cached.size >= 4)
                s.cached.delete(s.cached.keys().next().value!);
              s.cached.set(path, event.folder);
            }
            setView((v) =>
              current() && v && v.path === path
                ? { ...v, folder: event.folder, scanning: false }
                : v,
            );
          } else if (event.type === "partial" && start) {
            setView((v) =>
              current() && v && v.path === path
                ? { ...v, folder: event.folder, scanned: event.scanned }
                : v,
            );
          } else if (event.type === "progress") {
            setView((v) =>
              current() && v && v.path === path
                ? { ...v, scanned: event.scanned }
                : v,
            );
          }
        })
        .catch((e: Error) => {
          if (signal.aborted || s !== session.current) return;
          if (!start && revision !== s.revision) return;
          if (start) {
            s.ready = false;
            s.lifetime.abort();
            s.request?.abort();
            s.cached.clear();
          }
          setView((v) =>
            s === session.current &&
            v &&
              (start || (revision === s.revision && v.path === path))
              ? { ...v, folder: undefined, scanning: false, error: e.message }
              : v,
          );
        });
    },
    [],
  );

  const open = useCallback(
    (root: string) => {
      release();
      const s: Session = {
        id: crypto.randomUUID(),
        root,
        lifetime: new AbortController(),
        cached: new Map(),
        ready: false,
        revision: 0,
      };
      session.current = s;
      read(s, root, true);
    },
    [release, read],
  );
  function show(path: string, cursor?: UsageCursor) {
    // The lifetime stream stays open after its final result. Neither a partial
    // page nor a breadcrumb click may start a second walk before that result.
    if (session.current?.ready) read(session.current, path, false, cursor);
  }
  return { view, open, show, close };
}
