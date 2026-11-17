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
  activate,
}: {
  folder: UsageFolder;
  selected: string | null;
  activate: (item: UsageItem) => void;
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
        <span className="usage-map-empty">No allocated file space</span>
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
              key={index}
              className="usage-other"
              style={style}
              title="Items on other pages"
            >
              {rect.width >= 120 && rect.height >= 40 && "Items on other pages"}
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
            key={index}
            className={`usage-block tint-${index % 4}`}
            style={style}
            aria-label={label}
            title={label}
            aria-pressed={selected === item.name}
            tabIndex={-1}
            onClick={() => activate(item)}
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
}: {
  folder: UsageFolder;
  show: (name: string, cursor?: UsageCursor) => void;
  reveal: (item: UsageItem) => void;
}) {
  const [selected, setSelected] = useState<UsageItem | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const rows = useVirtualizer({
    count: folder.items.length,
    estimateSize: () => 26,
    getScrollElement: () => scroll.current,
    overscan: 6,
  });
  function activate(item: UsageItem) {
    if (item.kind === "folder" && !item.excluded) {
      show((folder.path === "/" ? "" : folder.path) + "/" + item.name);
    } else {
      setSelected(item);
      rows.scrollToIndex(folder.items.indexOf(item), { align: "auto" });
    }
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
    const item = direction === "before" ? folder.items[0] : folder.items.at(-1);
    if (item)
      show(folder.path, { name: item.name, size: item.size, direction });
  }
  return (
    <>
      <div className="usage-views">
        <MapView
          folder={folder}
          selected={selected?.name ?? null}
          activate={activate}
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
                    onClick={() => activate(item)}
                    onKeyDown={(event) => move(event, row.index)}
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
              <Button size="sm" onClick={() => show(folder.path)}>
                Return to first page
              </Button>
            )}
          </div>
          {folder.count > folder.items.length && (
            <div className="usage-pages">
              <Button
                size="icon"
                aria-label="Previous items"
                disabled={!folder.start}
                onClick={() => page("before")}
              >
                <ChevronLeft />
              </Button>
              <span>
                {(folder.start + 1).toLocaleString()}–
                {(folder.start + folder.items.length).toLocaleString()} of{" "}
                {folder.count.toLocaleString()}
              </span>
              <Button
                size="icon"
                aria-label="Next items"
                disabled={folder.start + folder.items.length >= folder.count}
                onClick={() => page("after")}
              >
                <ChevronRight />
              </Button>
            </div>
          )}
        </div>
      </div>
      <div className="usage-selection">
        <Button
          size="sm"
          disabled={!selected}
          onClick={() => selected && reveal(selected)}
        >
          <FolderOpen size={14} /> Reveal in folder
        </Button>
      </div>
    </>
  );
}

export function SpaceUsagePane({
  view,
  show,
  close,
  reveal,
}: {
  view: UsageView;
  show: (path: string, cursor?: UsageCursor) => void;
  close: () => void;
  reveal: (item: UsageItem) => void;
}) {
  const scanning = !view.folder && !view.error;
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
      {view.folder ? (
        <Items
          key={JSON.stringify([view.path, view.folder.start])}
          folder={view.folder}
          show={show}
          reveal={reveal}
        />
      ) : (
        <div className="usage-message">
          {scanning ? (
            <>
              <LoaderCircle size={18} className="spin" />
              <span>Scanning folder…</span>
              <Button variant="outline" size="sm" onClick={close}>
                Cancel scan
              </Button>
            </>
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
  if (!view.folder)
    return (
      <>
        <LoaderCircle size={11} className="spin" />
        {view.scanned.toLocaleString()} entries scanned
      </>
    );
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
