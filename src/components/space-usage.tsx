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
  FolderOpen,
  Link,
  LoaderCircle,
  Trash2,
} from "lucide-react";
import type {
  UsageCursor,
  UsageFolder,
  UsageItem,
} from "../../shared/space-usage";
import type { UsageView } from "../lib/use-space-usage";
import { formatSize } from "../lib/utils";
import { treemap } from "../lib/treemap";
import { FileIcon } from "./file-icon";
import { Button } from "./ui/button";
import { Tip } from "./ui/tooltip";

function percent(size: number, total: number) {
  if (!size || !total) return "0%";
  const value = (size / total) * 100;
  return value < 0.1
    ? "<0.1%"
    : value.toLocaleString(undefined, { maximumFractionDigits: 1 }) + "%";
}

function MapView({
  folder,
  selected,
  select,
  open,
  provisional,
}: {
  folder: UsageFolder;
  selected: string | null;
  select: (item: UsageItem) => void;
  open: (item: UsageItem) => void;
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
  const boxes = useMemo(() => {
    const sizes = folder.items.map((item) => item.size);
    // On paginated folders reserve the actual share of items on other pages.
    sizes.push(Math.max(0, folder.size - sizes.reduce((sum, n) => sum + n, 0)));
    return treemap(sizes, bounds.width, bounds.height);
  }, [folder, bounds]);
  return (
    <div
      className="usage-map"
      ref={element}
      role="group"
      aria-label="Space usage treemap"
    >
      {folder.size === 0 && (
        <span className="usage-map-empty">
          {provisional
            ? "No allocated file space counted yet"
            : "No allocated file space"}
        </span>
      )}
      {boxes.map(({ index, rect }) => {
        const item = folder.items[index];
        const style = {
          left: rect.x,
          top: rect.y,
          width: rect.width,
          height: rect.height,
        };
        if (!item)
          return (
            <div
              key="other"
              className="usage-other"
              style={style}
              title={
                provisional ? "Other completed items" : "Items on other pages"
              }
            >
              {rect.width >= 120 && rect.height >= 40 &&
                (provisional ? "Other completed items" : "Items on other pages")}
            </div>
          );
        const label =
          item.name +
          " · " +
          formatSize(item.size) +
          " · " +
          percent(item.size, folder.size);
        return (
          <button
            key={"item:" + item.name}
            className={`usage-block tint-${index % 4}`}
            style={style}
            aria-label={label}
            title={label}
            aria-pressed={selected === item.name}
            tabIndex={-1}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              select(item);
            }}
            onDoubleClick={() => open(item)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && item.kind === "folder" && !event.repeat) {
                event.preventDefault();
                open(item);
              }
            }}
          >
            {rect.width >= 72 && rect.height >= 28 && (
              <span>
                <FileIcon kind={item.kind} />
                <span>{item.name}</span>
              </span>
            )}
            {rect.width >= 88 && rect.height >= 48 && (
              <small>{formatSize(item.size)}</small>
            )}
          </button>
        );
      })}
    </div>
  );
}

function Items({
  folder,
  show,
  reveal,
  provisional,
  busy,
  deleteItem,
}: {
  folder: UsageFolder;
  show: (name: string, cursor?: UsageCursor) => void;
  reveal: (item: UsageItem) => void;
  provisional: boolean;
  busy: boolean;
  deleteItem: (item: UsageItem, permanent: boolean) => void;
}) {
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const selected = folder.items.find((item) => item.name === selectedName);
  const scroll = useRef<HTMLDivElement>(null);
  const rows = useVirtualizer({
    count: folder.items.length,
    getItemKey: (index) => folder.items[index].name,
    estimateSize: () => 26,
    getScrollElement: () => scroll.current,
    overscan: 6,
  });
  function canOpen(item: UsageItem | undefined): item is UsageItem {
    return !provisional && item?.kind === "folder" && !item.excluded;
  }
  function open(item: UsageItem) {
    if (canOpen(item))
      show((folder.path === "/" ? "" : folder.path) + "/" + item.name);
  }
  const canDelete = !provisional && !busy && !!selected?.deletionIdentity && !selected.excluded;
  function deleteFromKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Delete" || event.repeat || event.defaultPrevented ||
        event.altKey || event.ctrlKey || event.metaKey || !canDelete || !selected)
      return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target) ||
        target.isContentEditable || target.closest("input,textarea,select,[role='textbox']") ||
        document.querySelector('[role="menu"],[role="dialog"],[role="alertdialog"]'))
      return;
    event.preventDefault();
    deleteItem(selected, event.shiftKey);
  }
  function move(event: KeyboardEvent, index: number) {
    const positions: Record<string, number> = {
      ArrowUp: index - 1,
      ArrowDown: index + 1,
      Home: 0,
      End: folder.items.length - 1,
    };
    const next = positions[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const target = Math.max(0, Math.min(folder.items.length - 1, next));
    rows.scrollToIndex(target, { align: "auto" });
    requestAnimationFrame(() =>
      scroll.current
        ?.querySelector<HTMLButtonElement>(`[data-row="${target}"]`)
        ?.focus(),
    );
  }
  function page(direction: UsageCursor["direction"]) {
    if (provisional) return;
    const item = direction === "before" ? folder.items[0] : folder.items.at(-1);
    if (item)
      show(folder.path, { name: item.name, size: item.size, direction });
  }
  return (
    <div className="usage-results" onKeyDown={deleteFromKeys}>
      <div className="usage-views">
        <MapView
          folder={folder}
          selected={selected?.name ?? null}
          select={(item) => {
            setSelectedName(item.name);
            rows.scrollToIndex(folder.items.indexOf(item), { align: "auto" });
          }}
          open={open}
          provisional={provisional}
        />
        <div
          className="usage-list"
          role="group"
          aria-label="Items by space used"
        >
          <div className="usage-columns usage-head">
            <span>Name</span>
            <span>Size</span>
            <span>%</span>
          </div>
          <div className="usage-scroll" ref={scroll}>
            <div style={{ height: rows.getTotalSize(), position: "relative" }}>
              {rows.getVirtualItems().map((row) => {
                const item = folder.items[row.index];
                return (
                  <button
                    key={item.name}
                    className="usage-columns usage-row"
                    data-row={row.index}
                    style={{ transform: `translateY(${row.start}px)` }}
                    aria-pressed={selected?.name === item.name}
                    onFocus={() => setSelectedName(item.name)}
                    onClick={() => setSelectedName(item.name)}
                    onDoubleClick={() => open(item)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && canOpen(item)) {
                        event.preventDefault();
                        if (!event.repeat) open(item);
                        return;
                      }
                      move(event, row.index);
                    }}
                    title={
                      item.excluded
                        ? item.name + " · Excluded from this scan"
                        : item.name
                    }
                  >
                    <span className="row-name">
                      <FileIcon kind={item.kind} />
                      <span>{item.name}</span>
                      {item.isSymlink && (
                        <Link size={12} aria-label="Symbolic link" />
                      )}
                    </span>
                    <span>
                      {item.excluded ? "Excluded" : formatSize(item.size)}
                    </span>
                    <span>{percent(item.size, folder.size)}</span>
                  </button>
                );
              })}
            </div>
            {folder.count === 0 && (
              <p className="usage-list-empty">No items to show</p>
            )}
            {folder.count > 0 && !folder.items.length && (
              <Button
                size="sm"
                disabled={provisional}
                onClick={() => show(folder.path)}
              >
                Return to first page
              </Button>
            )}
          </div>
          {folder.count > folder.items.length && (
            <div className="usage-pages">
              <Button
                size="icon"
                aria-label="Previous items"
                disabled={provisional || !folder.start}
                onClick={() => page("before")}
              >
                <ChevronLeft />
              </Button>
              <span
                title={
                  provisional
                    ? "Pagination is available when the scan finishes."
                    : undefined
                }
              >
                {(folder.start + 1).toLocaleString()}–
                {(folder.start + folder.items.length).toLocaleString()} of{" "}
                {folder.count.toLocaleString()}
                {provisional ? " completed" : ""}
              </span>
              <Button
                size="icon"
                aria-label="Next items"
                disabled={
                  provisional || folder.start + folder.items.length >= folder.count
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
        {selected && <span className="usage-selected-name" title={selected.name}>{selected.name}</span>}
        <Button size="sm" disabled={!canOpen(selected)} onClick={() => selected && open(selected)}>
          <FolderOpen size={14} /> Open folder
        </Button>
        <Button
          size="sm"
          disabled={provisional || !selected}
          onClick={() => !provisional && selected && reveal(selected)}
        >
          <FolderOpen size={14} /> Reveal in folder
        </Button>
        <Button
          size="sm"
          disabled={!canDelete}
          aria-keyshortcuts="Delete"
          onClick={() => canDelete && selected && deleteItem(selected, false)}
        >
          <Trash2 size={14} /> Move to Trash
        </Button>
      </div>
    </div>
  );
}

export function SpaceUsagePane({
  view,
  show,
  close,
  reveal,
  busy,
  deleteItem,
}: {
  view: UsageView;
  show: (path: string, cursor?: UsageCursor) => void;
  close: () => void;
  reveal: (item: UsageItem) => void;
  busy: boolean;
  deleteItem: (item: UsageItem, permanent: boolean) => void;
}) {
  const scanning = view.scanning;
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);
  return (
    <section className="space-usage" aria-label="Space usage">
      <div className="usage-heading">
        <h2>Space usage</h2>
        <Button ref={back} size="sm" onClick={close}>
          <ArrowLeft size={14} /> Back to files
        </Button>
      </div>
      {scanning && (
        <div className="usage-progress">
          <span>
            <LoaderCircle size={14} className="spin" />
            {view.folder
              ? "Provisional results · Completed top-level items only"
              : "Scanning folder…"}
          </span>
          <Button variant="outline" size="sm" onClick={close}>
            Cancel scan
          </Button>
        </div>
      )}
      {view.folder ? (
        <Items
          key={JSON.stringify([view.path, view.folder.start])}
          folder={view.folder}
          show={show}
          reveal={reveal}
          provisional={scanning}
          busy={busy}
          deleteItem={deleteItem}
        />
      ) : (
        <div className="usage-message">
          {scanning ? (
            <span>Waiting for the first item to finish…</span>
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
        {view.folder && <> · {formatSize(view.folder.size)} provisional</>}
      </>
    );
  if (!view.folder) return null;
  const { count, size, skipped } = view.folder;
  return (
    <>
      {skipped > 0 && (
        <Tip
          label={`${skipped.toLocaleString()} entries could not be counted.${view.folder.linkLimit ? " This scan reached its hard-link tracking limit." : ""}`}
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
