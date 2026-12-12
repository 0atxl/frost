import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  ArrowLeft,
  ChevronRight,
  Copy,
  Focus,
  FoldVertical,
  FolderOpen,
  HardDrive,
  LoaderCircle,
  Minus,
  Plus,
  RefreshCw,
  ScanEye,
} from "lucide-react";
import {
  branchPageSize,
  maxBranchItems,
  type BranchItem,
} from "../../shared/folder-map";
import type { FileEntry } from "../../shared/types";
import { api } from "../lib/api";
import { useExplorerPreview } from "../lib/explorer";
import {
  connector,
  mapLayout,
  nodeHeight,
  nodeWidth,
  type MapBranch,
  type MapPoint,
} from "../lib/map-layout";
import { formatSize } from "../lib/utils";
import { FileIcon } from "./file-icon";
import { Button } from "./ui/button";

export interface MapLocation {
  root: string;
  target?: string;
  identity?: string;
}
interface Props {
  location: MapLocation;
  hidden: boolean;
  analyze: (path: string) => void;
  openFolder: (path: string) => void;
  close: () => void;
  preview: (file: FileEntry) => void;
  reveal: (item: BranchItem) => void;
  copyPath: (path: string) => void;
  resume?: () => void;
}

function inside(parent: string, child: string) {
  return (
    child === parent || child.startsWith(parent === "/" ? "/" : parent + "/")
  );
}
function pointKey(point: MapPoint) {
  return point.item.path + (point.more ? "/" : "");
}
function atLimit(branch?: MapBranch) {
  return (
    !!branch &&
    (branch.limit >= maxBranchItems || branch.result?.inspectionLimit)
  );
}
function description(item: BranchItem, branch?: MapBranch) {
  if (item.isSymlink) return "Symbolic link";
  if (item.excluded) return "Open separately";
  if (item.kind !== "folder")
    return item.size === undefined ? "File" : formatSize(item.size);
  if (branch?.loading) return "Loading…";
  if (branch?.error) return "Retry";
  const data = branch?.result;
  if (!data) return "Folder";
  return `${data.items.length}${data.more ? "+" : ""} ${data.items.length === 1 && !data.more ? "item" : "items"}${data.skipped ? " · Partial" : ""}`;
}

export function FolderMap({
  location,
  hidden,
  analyze,
  openFolder,
  close,
  preview,
  reveal,
  copyPath,
  resume,
}: Props) {
  const { root, target, identity } = location;
  const origin = useMemo<BranchItem>(
    () => ({
      path: root,
      name: root.split("/").pop() || "Filesystem",
      kind: "folder",
    }),
    [root],
  );
  const [branches, setBranches] = useState(new Map<string, MapBranch>());
  const [selected, select] = useState(root);
  const [zoom, setZoom] = useState(1);
  const [warning, setWarning] = useState("");
  const [revision, refresh] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const pending = useRef(new Map<string, AbortController>());
  const anchor = useRef<{
    path: string;
    offset?: number;
    focus?: boolean;
  } | null>({ path: root });
  const drag = useRef<{
    x: number;
    y: number;
    left: number;
    top: number;
  } | null>(null);
  const layout = useMemo(() => mapLayout(origin, branches), [origin, branches]);
  const current =
    layout.points.find((p) => !p.more && p.item.path === selected) ??
    layout.points[0];
  const item = current.item;
  const quickView = useExplorerPreview(preview, item.path);
  const trail: MapPoint[] = [];
  for (let p: MapPoint | undefined = current; p; p = p.parent) trail.unshift(p);

  const stop = useCallback((path: string) => {
    for (const [key, request] of pending.current) {
      if (inside(path, key)) {
        request.abort();
        pending.current.delete(key);
      }
    }
  }, []);
  const load = useCallback(
    async (path: string, limit = branchPageSize, pin = "") => {
      pending.current.get(path)?.abort();
      const controller = new AbortController();
      pending.current.set(path, controller);
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(15000),
      ]);
      setBranches((old) =>
        new Map(old).set(path, {
          result: old.get(path)?.result,
          loading: true,
          limit,
        }),
      );
      try {
        const result = await api.branch(root, path, hidden, limit, pin, signal);
        if (controller.signal.aborted) return;
        setBranches((old) => {
          const next = new Map(old);
          // A larger page re-reads the prefix. Keep open subtrees only when
          // their parent entries are still the same folders.
          const previous = old.get(path)?.result;
          if (previous) {
            const identities = new Map(
              result.items.map((n) => [n.path, n.deletionIdentity]),
            );
            for (const child of previous.items) {
              if (
                !next.has(child.path) ||
                identities.get(child.path) === child.deletionIdentity
              )
                continue;
              for (const key of next.keys())
                if (inside(child.path, key)) next.delete(key);
            }
          }
          return next.set(path, { result, limit });
        });
        return result;
      } catch (error) {
        if (controller.signal.aborted) return;
        const message = signal.aborted
          ? "This folder did not respond."
          : (error as Error).message;
        setWarning(message);
        setBranches((old) => new Map(old).set(path, { error: message, limit }));
      } finally {
        if (pending.current.get(path) === controller)
          pending.current.delete(path);
      }
    },
    [root, hidden],
  );

  useEffect(() => {
    let live = true;
    select(root);
    setBranches(new Map());
    setWarning("");
    const names =
      target && inside(root, target)
        ? target.slice(root.length).split("/").filter(Boolean)
        : [];
    async function initial() {
      let path = root;
      const pageSize = Math.max(
        1,
        Math.min(branchPageSize, Math.floor(600 / Math.max(names.length, 1))),
      );
      for (let i = 0; ; i++) {
        if (i >= 64) {
          setWarning(
            "This path is very deep. Choose Open in files to continue.",
          );
          anchor.current = { path, focus: true };
          select(path);
          return;
        }
        const result = await load(path, pageSize, names[i] ?? "");
        if (!live || !result) return;
        if (!names[i]) {
          anchor.current = { path, focus: true };
          select(path);
          return;
        }
        const node = result.items.find((child) => child.name === names[i]);
        const last = i === names.length - 1;
        if (
          !node ||
          (!last && (node.kind !== "folder" || node.excluded)) ||
          (last && identity && node.deletionIdentity !== identity)
        ) {
          setWarning(
            "The selected item moved or changed. Refresh and select it again.",
          );
          select(path);
          return;
        }
        path = node.path;
        if (last) {
          anchor.current = { path, focus: true };
          select(path);
          return;
        }
      }
    }
    void initial();
    return () => {
      live = false;
      stop(root);
    };
  }, [root, target, identity, revision, load, stop]);

  function center(path: string, focus = false) {
    const box = viewport.current;
    const node = layout.points.find((p) => pointKey(p) === path);
    if (!box || !node) return;
    const padY = Math.max(30, (box.clientHeight - layout.height * zoom) / 2);
    box.scrollTo({
      left: (node.x + nodeWidth / 2) * zoom + 36 - box.clientWidth / 2,
      top: (node.y + nodeHeight / 2) * zoom + padY - box.clientHeight / 2,
    });
    if (focus)
      box
        .querySelectorAll<HTMLButtonElement>(".map-node")
        [layout.points.indexOf(node)]?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    const next = anchor.current,
      box = viewport.current;
    if (!next || !box) return;
    const node = layout.points.find(
      (p) => !p.more && p.item.path === next.path,
    );
    if (!node) return;
    if (next.offset === undefined) center(next.path, next.focus);
    else {
      const padY = Math.max(30, (box.clientHeight - layout.height * zoom) / 2);
      box.scrollTop = node.y * zoom + padY - next.offset;
      const right = (node.x + nodeWidth + 225) * zoom + 52;
      if (
        branches.has(node.item.path) &&
        right > box.scrollLeft + box.clientWidth
      )
        box.scrollLeft = Math.min(node.x * zoom + 20, right - box.clientWidth);
    }
    anchor.current = null;
  }, [layout, zoom, selected]);

  function collapse(path: string) {
    stop(path);
    setBranches(
      (old) => new Map([...old].filter(([key]) => !inside(path, key))),
    );
  }
  function toggle(point: MapPoint) {
    const node = point.item;
    const state = branches.get(node.path);
    const box = viewport.current;
    select(node.path);
    setWarning("");
    if (node.kind !== "folder" || node.excluded) return;
    if (point.more && atLimit(state)) {
      openFolder(node.path);
      return;
    }
    if (node.path === root && !point.more && state && !state.error) {
      center(root);
      return;
    }
    if (box && !point.more)
      anchor.current = {
        path: node.path,
        offset:
          point.y * zoom +
          Math.max(30, (box.clientHeight - layout.height * zoom) / 2) -
          box.scrollTop,
      };
    if (state && !point.more && !state.error) {
      collapse(node.path);
      return;
    }
    if (layout.points.length > 700) {
      setWarning("Collapse a branch before expanding more folders.");
      anchor.current = null;
      return;
    }
    const limit =
      point.more && state
        ? Math.min(maxBranchItems, state.limit + branchPageSize)
        : branchPageSize;
    if (point.more && state?.loading) return;
    void load(node.path, limit).then((result) => {
      if (!result || !box) return;
      if (point.more) {
        const known = new Set(state?.result?.items.map((n) => n.path));
        const path =
          result.items.find((n) => !known.has(n.path))?.path ?? node.path;
        anchor.current = { path, focus: true };
        select(path);
        return;
      }
      anchor.current = {
        path: node.path,
        offset:
          point.y * zoom +
          Math.max(30, (box.clientHeight - layout.height * zoom) / 2) -
          box.scrollTop,
      };
    });
  }
  function navigate(e: KeyboardEvent, point: MapPoint, index: number) {
    let next: MapPoint | undefined;
    if (e.key === "ArrowDown") next = layout.points[index + 1];
    else if (e.key === "ArrowUp") next = layout.points[index - 1];
    else if (e.key === "Home") next = layout.points[0];
    else if (e.key === "End") next = layout.points.at(-1);
    else if (e.key === "ArrowLeft") {
      if (!point.more && point.parent && branches.has(point.item.path))
        toggle(point);
      else next = point.parent;
    } else if (e.key === "ArrowRight") {
      next = layout.points.find((p) => p.parent === point);
      if (!next && !e.repeat) toggle(point);
    } else if (
      (e.code === "Space" || e.key === "Enter") &&
      !point.more &&
      point.item.kind !== "folder"
    ) {
      if (!e.repeat && !point.item.excluded) void quickView(point.item);
    } else return;
    e.preventDefault();
    if (next) {
      select(next.item.path);
      center(pointKey(next), true);
    }
  }
  function scale(value: number) {
    anchor.current = { path: item.path };
    setZoom(Math.max(0.6, Math.min(1.6, Math.round(value * 10) / 10)));
  }
  const chartWidth = layout.width * zoom,
    chartHeight = layout.height * zoom;
  return (
    <section className="folder-map" aria-label="Folder map">
      <div className="usage-heading">
        <h2>Folder map</h2>
        <Button
          size="sm"
          onClick={() => {
            stop(root);
            setBranches((old) => {
              const first = old.get(root);
              return first?.result
                ? new Map([[root, { ...first, loading: false }]])
                : new Map();
            });
            select(root);
            anchor.current = { path: root };
            if (!branches.get(root)?.result) refresh((v) => v + 1);
          }}
        >
          <FoldVertical />
          Collapse all
        </Button>
        <Button size="sm" onClick={() => refresh((v) => v + 1)}>
          <RefreshCw />
          Refresh
        </Button>
        {resume && (
          <Button size="sm" onClick={resume}>
            <HardDrive />
            Back to scan
          </Button>
        )}
        <Button size="sm" onClick={close}>
          <ArrowLeft />
          Back to files
        </Button>
      </div>
      <div className="map-tools">
        <div className="map-path" aria-label="Selected path">
          {trail.map((p, i) => (
            <span key={p.item.path}>
              {i > 0 && <ChevronRight size={12} />}
              <button
                title={p.item.path}
                onClick={() => {
                  select(p.item.path);
                  center(p.item.path, true);
                }}
              >
                {p.item.name}
              </button>
            </span>
          ))}
        </div>
        <Button
          size="icon"
          aria-label="Zoom out"
          disabled={zoom <= 0.6}
          onClick={() => scale(zoom - 0.1)}
        >
          <Minus />
        </Button>
        <button
          className="map-scale"
          aria-label="Reset zoom"
          onClick={() => {
            scale(1);
            center(item.path);
          }}
        >
          {Math.round(zoom * 100)}%
        </button>
        <Button
          size="icon"
          aria-label="Zoom in"
          disabled={zoom >= 1.6}
          onClick={() => scale(zoom + 0.1)}
        >
          <Plus />
        </Button>
        <Button
          size="icon"
          aria-label="Center selection"
          onClick={() => center(item.path)}
        >
          <Focus />
        </Button>
      </div>
      {warning && (
        <div className="map-warning" role="status">
          {warning}
        </div>
      )}
      <div
        className="map-viewport"
        ref={viewport}
        onPointerDown={(e) => {
          if (
            e.button !== 0 ||
            e.pointerType === "touch" ||
            (e.target as HTMLElement).closest("button")
          )
            return;
          const box = e.currentTarget;
          box.setPointerCapture(e.pointerId);
          drag.current = {
            x: e.clientX,
            y: e.clientY,
            left: box.scrollLeft,
            top: box.scrollTop,
          };
        }}
        onPointerMove={(e) => {
          const from = drag.current;
          if (!from || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          e.currentTarget.scrollLeft = from.left + from.x - e.clientX;
          e.currentTarget.scrollTop = from.top + from.y - e.clientY;
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
      >
        <div
          className="map-plane"
          style={{ width: chartWidth + 72, height: chartHeight + 60 }}
        >
          <div
            className="map-content"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `scale(${zoom})`,
            }}
          >
            <svg aria-hidden="true" width={layout.width} height={layout.height}>
              {layout.points.slice(1).map((p) => (
                <path
                  key={pointKey(p)}
                  d={connector(p)}
                  pathLength="1"
                  className={trail.includes(p) ? "on-path" : undefined}
                />
              ))}
            </svg>
            {layout.points.map((point, index) => {
              const n = point.item,
                state = branches.get(n.path);
              const dir = n.kind === "folder" && !n.excluded;
              const label = point.more
                ? atLimit(state)
                  ? "Open in files"
                  : "Show more"
                : n.name;
              return (
                <button
                  key={pointKey(point)}
                  className={`map-node${trail.includes(point) ? " on-path" : ""}`}
                  style={{
                    left: point.x,
                    top: point.y,
                    width: nodeWidth,
                    height: nodeHeight,
                  }}
                  aria-current={point === current}
                  aria-expanded={
                    dir && !point.more && index > 0 ? !!state : undefined
                  }
                  title={n.path}
                  onClick={() => toggle(point)}
                  onDoubleClick={() => {
                    if (!point.more && !n.excluded && !dir) void quickView(n);
                  }}
                  onKeyDown={(e) => navigate(e, point, index)}
                >
                  {point.more ? (
                    <Plus size={16} />
                  ) : (
                    <FileIcon kind={n.kind} size={21} />
                  )}
                  <span>
                    {label}
                    {!point.more && <small>{description(n, state)}</small>}
                  </span>
                  {!point.more &&
                    dir &&
                    (state?.loading ? (
                      <LoaderCircle className="spin" size={14} />
                    ) : (
                      index > 0 &&
                      (state && !state.error ? (
                        <Minus size={13} />
                      ) : (
                        <Plus size={13} />
                      ))
                    ))}
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <div className="usage-selection">
        <span className="usage-selected-name" title={item.path}>
          {item.name}
        </span>
        {!item.excluded &&
          (item.kind === "folder" ? (
            <Button size="sm" onClick={() => analyze(item.path)}>
              <HardDrive />
              Analyze this folder
            </Button>
          ) : (
            <Button size="sm" onClick={() => void quickView(item)}>
              <ScanEye />
              Quick View
            </Button>
          ))}
        <Button size="sm" onClick={() => copyPath(item.path)}>
          <Copy />
          Copy path
        </Button>
        {item.kind === "folder" && !item.excluded && (
          <Button size="sm" onClick={() => openFolder(item.path)}>
            <FolderOpen />
            Open in files
          </Button>
        )}
        {item.path !== root && (
          <Button size="sm" onClick={() => reveal(item)}>
            <FolderOpen />
            Reveal in folder
          </Button>
        )}
      </div>
    </section>
  );
}
