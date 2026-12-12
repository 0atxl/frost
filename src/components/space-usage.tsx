import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderOpen,
  Link,
  LoaderCircle,
  Network,
  RefreshCw,
  ScanEye,
  Trash2,
} from "lucide-react";
import type {
  UsageCursor,
  UsageFolder,
  UsageItem,
} from "../../shared/space-usage";
import type { FileEntry, FileKind } from "../../shared/types";
import type { UsageView } from "../lib/use-space-usage";
import { childPath, useExplorerPreview } from "../lib/explorer";
import { formatSize } from "../lib/utils";
import { treemap } from "../lib/treemap";
import { FileIcon } from "./file-icon";
import { Button } from "./ui/button";
import { Tip } from "./ui/tooltip";

type Mode = "folder" | "largest" | "types";
const kinds: Record<FileKind, string> = {
  folder: "Folders",
  image: "Images",
  video: "Video",
  audio: "Audio",
  pdf: "PDF",
  text: "Text",
  code: "Code",
  archive: "Archives",
  unknown: "Other files",
};
function percent(size: number, total: number) {
  if (!size || !total) return "0%";
  const value = (size / total) * 100;
  return value < 0.1
    ? "<0.1%"
    : value.toLocaleString(undefined, { maximumFractionDigits: 1 }) + "%";
}
// Keep the same hue across pages and resolve collisions among the leading tiles.
function tileTones(items: UsageItem[]) {
  const used = new Set<number>();
  return items.map(({ name }) => {
    if (used.size === 6) used.clear();
    let tone = 0;
    for (const c of name) tone = (tone * 31 + c.charCodeAt(0)) % 6;
    while (used.has(tone)) tone = (tone + 1) % 6;
    used.add(tone);
    return tone;
  });
}
function parentLabel(root: string, path: string) {
  const parts = path.slice(root === "/" ? 1 : root.length + 1).split("/");
  parts.pop();
  if (!parts.length) return root.split("/").pop() || "/";
  if (parts.length > 2) return "… / " + parts.slice(-2).join(" / ");
  return parts.join(" / ");
}
function locate(folder: UsageFolder, item: UsageItem) {
  return { ...item, path: item.path ?? childPath(folder.path, item.name) };
}
type Located = ReturnType<typeof locate>;

function MapView({
  folder,
  selected,
  select,
  open,
  provisional,
}: {
  folder: UsageFolder;
  selected?: Located;
  select: (item: Located) => void;
  open: (item: Located) => void;
  provisional: boolean;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) =>
      setBounds(entry.contentRect),
    );
    observer.observe(element.current!);
    return () => observer.disconnect();
  }, []);
  const items = folder.leaders ?? folder.items;
  const tones = useMemo(() => tileTones(items), [items]);
  const other = Math.max(
    0,
    folder.size - items.reduce((total, item) => total + item.size, 0),
  );
  const boxes = useMemo(
    () =>
      treemap(
        [...items.map((i) => i.size), other],
        bounds.width,
        bounds.height,
      ),
    [items, other, bounds],
  );
  const remaining = `${(folder.count - items.length).toLocaleString()} other items · ${formatSize(other)}`;
  return (
    <div
      className="usage-map"
      ref={element}
      role="group"
      aria-label="Space usage treemap"
    >
      {!folder.size && (
        <span className="usage-map-empty">
          {provisional
            ? folder.overview?.largest.length
              ? "View Largest files while folders are counted"
              : "Waiting for a completed item…"
            : "No allocated file space"}
        </span>
      )}
      {boxes.map(({ index, rect }) => {
        const style = {
          left: rect.x,
          top: rect.y,
          width: rect.width,
          height: rect.height,
        };
        if (!items[index])
          return (
            <div
              key="other"
              className="usage-other"
              style={style}
              title={remaining}
            >
              {rect.width >= 94 && rect.height >= 48 && remaining}
            </div>
          );
        const item = locate(folder, items[index]);
        const parts = folder.leaders?.[index].breakdown ?? [];
        const sizes = parts.map((part) => part.size);
        const rest = item.size - sizes.reduce((sum, size) => sum + size, 0);
        const nested =
          parts.length > 0 && rect.width >= 160 && rect.height >= 150
            ? treemap(
                [...sizes, Math.max(0, rest)],
                rect.width - 20,
                rect.height - 84,
              )
            : [];
        const label = [
          item.name,
          formatSize(item.size),
          percent(item.size, folder.size),
        ].join(" · ");
        return (
          <button
            key={item.path}
            className={`usage-block tone-${tones[index]}`}
            style={style}
            aria-label={label}
            title={label}
            tabIndex={-1}
            aria-pressed={
              selected?.path === item.path ||
              !!selected?.path.startsWith(item.path + "/")
            }
            onClick={() => select(item)}
            onDoubleClick={() => open(item)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (!e.repeat) open(item);
              }
            }}
          >
            {rect.width >= 72 && rect.height >= 28 && (
              <span>
                <FileIcon kind={item.kind} />
                <span>{item.name}</span>
              </span>
            )}
            {rect.width >= 88 && rect.height >= 50 && (
              <small>{formatSize(item.size)}</small>
            )}
            {nested.map(({ index: i, rect: child }) => {
              const part = parts[i];
              const name = part?.name ?? "Other items";
              const size = formatSize(part?.size ?? rest);
              const path = part && childPath(item.path, part.name);
              return (
                <span
                  className="usage-subtile"
                  key={i}
                  aria-hidden="true"
                  title={name + " · " + size}
                  data-active={
                    path &&
                    (selected?.path === path ||
                      selected?.path.startsWith(path + "/"))
                  }
                  style={{
                    left: child.x + 10,
                    top: child.y + 54,
                    width: child.width,
                    height: child.height,
                  }}
                >
                  {child.width >= 62 && child.height >= 26 && (
                    <span>{name}</span>
                  )}
                  {child.width >= 72 && child.height >= 48 && (
                    <span>{size}</span>
                  )}
                </span>
              );
            })}
            {rect.width >= 105 && rect.height >= 88 && (
              <small>{percent(item.size, folder.size)}</small>
            )}
          </button>
        );
      })}
    </div>
  );
}

interface Props {
  view: UsageView;
  show: (path: string, cursor?: UsageCursor) => void;
  close: () => void;
  refresh: () => void;
  reveal: (item: Located) => void;
  map: (item?: Located) => void;
  preview: (file: FileEntry) => void;
  copyPath: (path: string) => void;
  busy: boolean;
  deleteItem: (item: Located, permanent: boolean) => void;
}

function Items({
  view,
  folder,
  show,
  reveal,
  map,
  preview,
  copyPath,
  busy,
  deleteItem,
}: Props & { folder: UsageFolder }) {
  const overview = folder.overview;
  const [mode, setMode] = useState<Mode>("folder");
  const [choice, choose] = useState<Located>();
  const [query, setQuery] = useState("");
  const [min, setMin] = useState("");
  const [kind, setKind] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const provisional = view.scanning;
  const display = overview ? mode : "folder";
  const list = useMemo(() => {
    if (display === "types") return [];
    const needle = query.trim().toLowerCase();
    const source =
      display === "largest"
        ? overview!.largest.filter(
            (item) =>
              (!kind || item.kind === kind) &&
              item.size >= Number(min) * 1024 ** 2 &&
              (!needle || item.path!.toLowerCase().includes(needle)),
          )
        : folder.items;
    return source.map((item) => locate(folder, item));
  }, [folder, display, overview, query, min, kind]);
  const height = display === "largest" ? 44 : 32;
  const rows = useVirtualizer({
    count: list.length,
    getItemKey: (index) => list[index].path,
    estimateSize: () => height,
    getScrollElement: () => scroll.current,
    overscan: 6,
  });
  useEffect(() => {
    rows.measure();
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [display, query, min, kind, rows]);
  const selected =
    choice &&
    (list.find(
      (i) =>
        i.path === choice.path &&
        i.deletionIdentity === choice.deletionIdentity,
    ) ??
      (display === "folder" &&
      folder.leaders?.some(
        (i) =>
          i.name === choice.name &&
          i.deletionIdentity === choice.deletionIdentity,
      )
        ? choice
        : undefined));
  const quickView = useExplorerPreview(preview, selected?.path ?? "");
  const selectable = !provisional && !!selected && !selected.excluded;
  const canPreview =
    selectable &&
    selected.kind !== "folder" &&
    !selected.isSymlink &&
    !!selected.deletionIdentity;
  const canDelete =
    selectable && !busy && !!selected.deletionIdentity && !selected.readOnly;
  function change(next: Mode) {
    setMode(next);
    choose(undefined);
  }
  function open(item: Located) {
    if (provisional || item.excluded) return;
    if (item.kind === "folder") show(item.path);
    else if (!item.isSymlink && item.deletionIdentity) void quickView(item);
  }
  function keys(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.repeat ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !selected
    )
      return;
    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      !event.currentTarget.contains(target) ||
      target.isContentEditable ||
      target.closest("input,textarea,select,[role='textbox']") ||
      document.querySelector(
        '[role="menu"],[role="dialog"],[role="alertdialog"]',
      )
    )
      return;
    if (event.key === "Delete" && canDelete) {
      event.preventDefault();
      deleteItem(selected, event.shiftKey);
    } else if (
      event.code === "Space" &&
      target.closest(".usage-row,.usage-block") &&
      canPreview
    ) {
      event.preventDefault();
      open(selected);
    }
  }
  function move(event: KeyboardEvent, index: number) {
    const positions: Record<string, number> = {
      ArrowUp: index - 1,
      ArrowDown: index + 1,
      Home: 0,
      End: list.length - 1,
    };
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) open(list[index]);
      return;
    }
    const next = positions[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const target = Math.max(0, Math.min(list.length - 1, next));
    rows.scrollToIndex(target, { align: "auto" });
    requestAnimationFrame(() =>
      scroll.current
        ?.querySelector<HTMLButtonElement>(`[data-row="${target}"]`)
        ?.focus(),
    );
  }
  function page(direction: UsageCursor["direction"]) {
    const item = direction === "before" ? folder.items[0] : folder.items.at(-1);
    if (item && !provisional)
      show(folder.path, { name: item.name, size: item.size, direction });
  }
  const total = display === "folder" ? folder.size : overview!.counted;
  return (
    <div className="usage-results" onKeyDown={keys}>
      <div className="usage-tools">
        {overview ? (
          <>
            <div
              className="usage-modes"
              role="group"
              aria-label="Explore disk usage"
            >
              {(["folder", "largest", "types"] as const).map((m) => (
                <button
                  key={m}
                  aria-pressed={mode === m}
                  onClick={() => change(m)}
                >
                  {
                    {
                      folder: "By folder",
                      largest: "Largest files",
                      types: "File types",
                    }[m]
                  }
                </button>
              ))}
            </div>
            <span>
              {formatSize(overview.counted)} on disk ·{" "}
              {overview.fileCount.toLocaleString()} files
            </span>
            {overview.free !== undefined && (
              <span>{formatSize(overview.free)} free on volume</span>
            )}
            {overview.excluded > 0 && <span>{overview.excluded} excluded</span>}
          </>
        ) : (
          <Button
            size="sm"
            disabled={provisional}
            onClick={() => show(view.root)}
          >
            <ArrowLeft />
            Scan root
          </Button>
        )}
        {folder.skipped > 0 && (
          <span className="usage-warning">
            {folder.skipped.toLocaleString()} skipped
          </span>
        )}
      </div>
      <div className="usage-views">
        <MapView
          folder={folder}
          selected={selected}
          provisional={provisional}
          open={open}
          select={(item) => {
            setMode("folder");
            choose(item);
            const index = folder.items.findIndex((i) => i.name === item.name);
            if (index >= 0)
              requestAnimationFrame(() =>
                rows.scrollToIndex(index, { align: "auto" }),
              );
          }}
        />
        <div
          className="usage-list"
          role="group"
          aria-label="Items by space used"
        >
          {display === "largest" && overview && (
            <div className="usage-filter">
              <input
                aria-label="Filter by name, path or extension"
                placeholder="Name, path or .ext"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <input
                aria-label="Minimum size in MB"
                type="number"
                min="0"
                placeholder="Min MB"
                value={min}
                onChange={(e) => setMin(e.target.value)}
              />
              <select
                aria-label="File type"
                value={kind}
                onChange={(e) => setKind(e.target.value)}
              >
                <option value="">All types</option>
                {overview.types.map((t) => (
                  <option key={t.kind} value={t.kind}>
                    {kinds[t.kind]}
                  </option>
                ))}
              </select>
              <span>
                {list.length.toLocaleString()} matches in{" "}
                {overview.largest.length < overview.fileCount
                  ? `top ${overview.largest.length} files`
                  : "all counted files"}
              </span>
            </div>
          )}
          <div className="usage-columns usage-head">
            <span>{display === "types" ? "Type" : "Name"}</span>
            <span>On disk</span>
            <span>Share</span>
          </div>
          <div className="usage-scroll" ref={scroll}>
            {display === "types" ? (
              overview?.types.map((t) => (
                <button
                  key={t.kind}
                  className="usage-columns usage-type"
                  title={`See largest ${kinds[t.kind].toLowerCase()}`}
                  onClick={() => {
                    setKind(t.kind);
                    setQuery("");
                    setMin("");
                    change("largest");
                  }}
                >
                  <span>
                    <FileIcon kind={t.kind} />
                    {kinds[t.kind]} · {t.count.toLocaleString()}
                  </span>
                  <span>{formatSize(t.size)}</span>
                  <span>{percent(t.size, total)}</span>
                </button>
              ))
            ) : (
              <div
                style={{ height: rows.getTotalSize(), position: "relative" }}
              >
                {rows.getVirtualItems().map((row) => {
                  const item = list[row.index];
                  const share = percent(item.size, total);
                  return (
                    <button
                      key={item.path}
                      className="usage-columns usage-row"
                      data-row={row.index}
                      style={{
                        height,
                        transform: `translateY(${row.start}px)`,
                      }}
                      aria-pressed={selected?.path === item.path}
                      onFocus={() => choose(item)}
                      onClick={() => choose(item)}
                      onDoubleClick={() => open(item)}
                      onKeyDown={(e) => move(e, row.index)}
                      title={
                        item.path +
                        (item.excluded ? " · Excluded from this scan" : "")
                      }
                    >
                      <span className="row-name">
                        <FileIcon kind={item.kind} />
                        <span>
                          {item.name}
                          {display === "largest" && (
                            <small>{parentLabel(folder.path, item.path)}</small>
                          )}
                        </span>
                        {item.isSymlink && (
                          <Link size={12} aria-label="Symbolic link" />
                        )}
                      </span>
                      <span>
                        {item.excluded ? "Excluded" : formatSize(item.size)}
                        {!item.excluded && (
                          <span className="usage-track">
                            <i
                              style={{
                                width: total
                                  ? (item.size / total) * 100 + "%"
                                  : 0,
                              }}
                            />
                          </span>
                        )}
                      </span>
                      <span>{share}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {!(display === "types" ? overview?.types.length : list.length) && (
              <p className="usage-list-empty">
                {provisional ? "Counting files…" : "No items to show"}
                {!provisional && display === "folder" && folder.count > 0 && (
                  <Button size="sm" onClick={() => show(folder.path)}>
                    Return to first page
                  </Button>
                )}
              </p>
            )}
          </div>
          {display === "folder" && folder.count > folder.items.length && (
            <div className="usage-pages">
              <Button
                size="icon"
                aria-label="Previous items"
                disabled={provisional || !folder.start}
                onClick={() => page("before")}
              >
                <ChevronLeft />
              </Button>
              <span>
                {(folder.start + 1).toLocaleString()}–
                {(folder.start + folder.items.length).toLocaleString()} of{" "}
                {folder.count.toLocaleString()}
                {provisional ? " completed" : ""}
              </span>
              <Button
                size="icon"
                aria-label="Next items"
                disabled={
                  provisional ||
                  folder.start + folder.items.length >= folder.count
                }
                onClick={() => page("after")}
              >
                <ChevronRight />
              </Button>
            </div>
          )}
        </div>
      </div>
      <div className="usage-selection">
        {selected && (
          <span className="usage-selected-name" title={selected.path}>
            {display === "largest" &&
              parentLabel(folder.path, selected.path) + " / "}
            {selected.name}
            {selected.readOnly && " · Read-only"}
          </span>
        )}
        {selectable && selected && (
          <>
            {selected.kind === "folder" || canPreview ? (
              <Button size="sm" onClick={() => open(selected)}>
                {selected.kind === "folder" ? (
                  <>
                    <FolderOpen />
                    Open folder
                  </>
                ) : (
                  <>
                    <ScanEye />
                    Quick View
                  </>
                )}
              </Button>
            ) : null}
            <Button size="sm" onClick={() => copyPath(selected.path)}>
              <Copy />
              Copy path
            </Button>
            <Button size="sm" onClick={() => map(selected)}>
              <Network />
              Show in map
            </Button>
          </>
        )}
        <Button
          size="sm"
          disabled={provisional || !selected}
          onClick={() => selected && reveal(selected)}
        >
          <FolderOpen />
          Reveal in folder
        </Button>
        <Button
          size="sm"
          disabled={!canDelete}
          aria-keyshortcuts="Delete"
          onClick={() => canDelete && selected && deleteItem(selected, false)}
        >
          <Trash2 />
          Move to Trash
        </Button>
      </div>
    </div>
  );
}

export function SpaceUsagePane(props: Props) {
  const { view, close, refresh, map } = props;
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);
  return (
    <section className="space-usage" aria-label="Space usage">
      <div className="usage-heading">
        <h2>Space usage</h2>
        <Button size="sm" onClick={() => map()}>
          <Network />
          Folder map
        </Button>
        <Button size="sm" disabled={view.scanning} onClick={refresh}>
          <RefreshCw />
          Rescan
        </Button>
        <Button ref={back} size="sm" onClick={close}>
          <ArrowLeft />
          Back to files
        </Button>
      </div>
      {view.scanning && (
        <div className="usage-progress">
          <span>
            <LoaderCircle size={14} className="spin" />
            {view.stale
              ? "Rescanning · Showing previous results"
              : view.folder
                ? "Provisional · Counting files"
                : "Scanning folder…"}
          </span>
          {!view.stale && view.folder?.overview?.branch && (
            <span className="usage-branch" title={view.folder.overview.branch}>
              {view.folder.overview.branch}
            </span>
          )}
          <Button variant="outline" size="sm" onClick={close}>
            Cancel scan
          </Button>
        </div>
      )}
      {view.folder ? (
        <Items
          key={JSON.stringify([view.folder.path, view.folder.start])}
          {...props}
          folder={view.folder}
        />
      ) : (
        <div className="usage-message">
          {view.scanning ? (
            "Reading entries…"
          ) : (
            <span role="alert">{view.error}</span>
          )}
        </div>
      )}
    </section>
  );
}

export function UsageStatus({ view }: { view: UsageView }) {
  if (view.error) return <>Scan stopped</>;
  if (view.scanning)
    return (
      <>
        <LoaderCircle size={11} className="spin" />
        {view.scanned.toLocaleString()} entries scanned
      </>
    );
  if (!view.folder) return null;
  const { count, size, skipped, linkLimit } = view.folder;
  return (
    <>
      {skipped > 0 && (
        <Tip
          label={`${skipped.toLocaleString()} entries could not be counted.${linkLimit ? " Hard-link tracking limit reached." : ""}`}
        >
          <span className="usage-partial" tabIndex={0}>
            Partial results
          </span>
        </Tip>
      )}
      <span>
        {count.toLocaleString()} {count === 1 ? "item" : "items"} ·{" "}
        {formatSize(size)}
      </span>
    </>
  );
}
