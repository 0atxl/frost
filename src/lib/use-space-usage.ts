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
  stale?: boolean;
}

interface Session {
  id: string;
  root: string;
  path: string;
  lifetime: AbortController;
  request?: AbortController;
  overview?: UsageFolder["overview"];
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
    function read(
      s: Session, path: string, start: boolean, cursor?: UsageCursor, returnTo?: string,
    ) {
      s.path = returnTo ?? path;
      s.request?.abort();
      const controller = start ? s.lifetime : new AbortController();
      s.request = start ? undefined : controller;
      const revision = ++s.revision;
      const cached = !cursor && s.cached.get(path);
      setView(previous => {
        const stale = !!(start && returnTo && previous?.folder && previous.root === s.root);
        return {
          root: s.root, path, stale, scanned: 0, scanning: !cached,
          folder: cached || (stale ? previous?.folder : undefined),
        };
      });
      if (cached) return;
      const signal = controller.signal;
      const current = () =>
        !signal.aborted && s === session.current && revision === s.revision;
      void api
        .spaceUsage({ id: s.id, path, start, cursor }, signal, (event) => {
          if (!current()) return;
          if (event.type === "folder") {
            if (start) {
              s.ready = true;
              s.overview = event.folder.overview;
            } else if (path === s.root) event.folder.overview = s.overview;
            if (!cursor) {
              // Keep the scan root and three branch pages. Returning to
              // the root must not trigger a second walk of the entire tree.
              if (s.cached.size >= 4) {
                const oldest = [...s.cached.keys()].find((key) => key !== s.root);
                if (oldest) s.cached.delete(oldest);
              }
              s.cached.set(path, event.folder);
            }
            if (returnTo && returnTo !== path) {
              read(s, returnTo, false);
              return;
            }
            setView((v) =>
              current() && v && v.path === path
                ? { ...v, folder: event.folder, scanning: false, stale: false }
                : v,
            );
          } else if (event.type === "partial" && start) {
            setView((v) =>
              current() && v && v.path === path
                ? { ...v, folder: v.stale ? v.folder : event.folder, scanned: event.scanned }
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
    (root: string, returnTo?: string) => {
      release();
      const s: Session = {
        id: crypto.randomUUID(),
        root,
        path: root,
        lifetime: new AbortController(),
        cached: new Map(),
        ready: false,
        revision: 0,
      };
      session.current = s;
      read(s, root, true, undefined, returnTo);
    },
    [release, read],
  );
  const rescan = useCallback((affected: string[]) => {
    const s = session.current;
    if (s && affected.some((path) =>
      path === s.root || path.startsWith(s.root === "/" ? "/" : s.root + "/") ||
      s.root.startsWith(path + "/")))
      open(s.root, s.path);
  }, [open]);
  function show(path: string, cursor?: UsageCursor) {
    // The lifetime stream stays open after its final result. Neither a partial
    // page nor a breadcrumb click may start a second walk before that result.
    if (session.current?.ready) read(session.current, path, false, cursor);
  }
  function refresh() {
    const s = session.current;
    if (s) open(s.root, s.path);
  }
  return { view, open, show, close, rescan, refresh };
}
