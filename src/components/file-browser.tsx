import {
  Component,
  createRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
} from "@tanstack/react-virtual";
import * as Context from "@radix-ui/react-context-menu";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  Check,
  Copy,
  ExternalLink,
  FileOutput,
  SquareArrowOutUpRight,
  FolderOpen,
  HardDrive,
  Link2,
  Scissors,
  Eraser,
  Pencil,
  ScanEye,
  Trash2,
  MoveRight,
  Link,
  SearchX,
  FolderPlus,
  CircleAlert,
  Info,
  Clipboard,
  Layers,
  Eye,
  LayoutGrid,
  Network,
  List,
  Star,
} from "lucide-react";
import type { FileEntry } from "../../shared/types";
import { isWordDocument } from "../../shared/conversion";
import { extractionLabel, extractionStem } from "../../shared/archives";
import { thumbnailUrl } from "@/lib/api";
import { CachedThumbnail } from "./cached-thumbnail";
import { fileType, formatDate, formatSize, type SortBy } from "@/lib/utils";
import { FileIcon } from "./file-icon";
import { OpenWithSubmenu } from "./open-with";
import { Button } from "./ui/button";

export type FileAction =
  | "open"
  | "preview"
  | "info"
  | "folder-map"
  | "space-usage"
  | "rename"
  | "copy"
  | "cut"
  | "move"
  | "copy-path"
  | "add-to-collection"
  | "add-to-shelf"
  | "compress"
  | "convert"
  | "remove-metadata"
  | "extract"
  | "pin"
  | "new-tab"
  | "external"
  | "open-with"
  | "trash";
const actions: {
  id: FileAction;
  label: string;
  icon: typeof Copy;
  shortcut?: string;
}[] = [
  { id: "open", label: "Open folder", icon: FolderOpen },
  {
    id: "new-tab",
    label: "Open folder in new tab",
    icon: SquareArrowOutUpRight,
  },
  { id: "pin", label: "Pin folder", icon: Star },
  { id: "folder-map", label: "Folder map", icon: Network },
  { id: "space-usage", label: "Show space usage", icon: HardDrive },
  { id: "external", label: "Open in default app", icon: ExternalLink },
  { id: "open-with", label: "Open with…", icon: ExternalLink },
  { id: "preview", label: "Quick View", icon: ScanEye, shortcut: "Space" },
  { id: "info", label: "Get info", icon: Info },
  { id: "rename", label: "Rename", icon: Pencil, shortcut: "F2" },
  { id: "copy", label: "Copy", icon: Copy, shortcut: "Ctrl C" },
  { id: "cut", label: "Cut", icon: Scissors, shortcut: "Ctrl X" },
  { id: "move", label: "Move to…", icon: MoveRight },
  { id: "copy-path", label: "Copy path", icon: Link2 },
  { id: "add-to-collection", label: "Add to collection…", icon: BookmarkPlus },
  { id: "add-to-shelf", label: "Add to shelf", icon: Layers },
  { id: "trash", label: "Move to Trash", icon: Trash2, shortcut: "Del" },
];
export function fileActionsFor(
  selection: FileEntry[],
  contextEntries?: FileEntry[],
) {
  const [file] = selection;
  const count = selection.length;
  const available = actions.filter((action) =>
    action.id === "open" || action.id === "new-tab" || action.id === "pin" || (action.id === "space-usage" || action.id === "folder-map")
      ? count === 1 && file?.kind === "folder"
      : action.id === "preview" ||
          action.id === "external" ||
          action.id === "open-with"
        ? count === 1 && file?.kind !== "folder"
        : action.id === "rename" || action.id === "info"
          ? count === 1
          : true,
  );
  const hasImage = selection.some((entry) => entry.kind === "image");
  if (hasImage || selection.some((entry) => entry.kind === "pdf" || isWordDocument(entry)))
    available.push({ id: "convert", label: "Convert…", icon: FileOutput });
  if (hasImage)
    available.push({ id: "remove-metadata", label: "Remove metadata…", icon: Eraser });
  if (contextEntries && file && count > 0) {
    available.push({ id: "compress", label: "Compress to ZIP", icon: Archive });
    const stem =
      count === 1 && file.kind !== "folder" && extractionStem(file.name);
    if (stem) {
      const siblings = new Set(contextEntries.map((entry) => entry.name));
      available.push({
        id: "extract",
        label: extractionLabel(stem, siblings),
        icon: FolderOpen,
      });
    }
  }
  const groups: FileAction[][] = [
    ["open", "new-tab", "preview", "external", "open-with", "info"],
    ["folder-map", "space-usage", "pin"],
    ["rename", "copy", "cut", "move", "copy-path"],
    ["add-to-collection", "add-to-shelf"],
    ["convert", "remove-metadata", "compress", "extract"],
    ["trash"],
  ];
  return groups.flatMap((group, index) => available.filter(action => group.includes(action.id))
    .map((action, position) => ({...action, divider: index > 0 && position === 0})));
}
export function fileActionDisabled(
  action: FileAction,
  files: FileEntry[],
  readOnly = false,
  busy = false,
) {
  if (action === "space-usage" || action === "folder-map")
    return files.some((file) => !file.accessible || file.isSymlink);
  if (action === "add-to-collection" || action === "add-to-shelf")
    return !files.some((file) => file.kind !== "folder");
  if (busy && ["rename", "copy", "cut", "move", "trash", "compress", "extract", "convert", "remove-metadata"].includes(action))
    return true;
  if (action === "compress" || action === "extract")
    return (
      readOnly ||
      files.some((file) => !file.writable || !file.accessible || file.isSymlink)
    );
  if (action === "cut" || action === "move")
    return readOnly || files.some((file) => !file.writable && !file.movableLink);
  return ["rename", "trash"].includes(action)
    ? files.some((file) => !file.writable)
    : ["open", "new-tab", "preview", "external", "open-with"].includes(
        action,
      ) && files.some((file) => !file.accessible);
}
function Thumbnail({ file }: { file: FileEntry }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [file.path, file.modified]);
  const cached = file.kind === "pdf" || file.kind === "video" ||
    (file.kind === "image" && file.extension !== "svg");
  return (
    <div className={`thumbnail thumbnail-${file.kind}`}>
      {cached && file.accessible ? (
        <CachedThumbnail file={file} />
      ) : file.kind === "image" && !failed && file.accessible ? (
        <img
          src={thumbnailUrl(file)}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      ) : (
        <>
          <FileIcon kind={file.kind} size={44} />
        </>
      )}
      {file.isSymlink && (
        <span
          className="symlink-badge"
          aria-label="Symbolic link"
          title="Symbolic link"
        >
          <Link size={12} />
        </span>
      )}
      {!file.accessible && (
        <span className="unavailable-badge" aria-label="Unavailable">
          <CircleAlert size={13} />
        </span>
      )}
    </div>
  );
}
interface Props {
  files: FileEntry[];
  directoryEntries: FileEntry[];
  view: "grid" | "list";
  showThumbnails: boolean;
  showKind: boolean;
  selected: Set<string>;
  cutPaths: Set<string>;
  busy: boolean;
  loading: boolean;
  query: string;
  sort: SortBy;
  direction: "asc" | "desc";
  onSort: (sort: SortBy) => void;
  onSelect: (
    file: FileEntry,
    event: Pick<MouseEvent, "shiftKey" | "metaKey" | "ctrlKey">,
  ) => void;
  onOpen: (file: FileEntry) => void;
  onAction: (action: FileAction, files?: FileEntry[]) => void;
  onNew: () => void;
  onClearFilter: () => void;
  onClearSelection: () => void;
  onPasteFiles: () => void;
  canPaste: boolean;
  hidden: boolean;
  onToggleHidden: () => void;
  onViewChange: (view: "list" | "grid") => void;
  onTogglePreview: () => void;
  previewOpen: boolean;
  readOnly: boolean;
  onSelectMany: (paths: Set<string>) => void;
  isPinned: (path: string) => boolean;
  currentPath: string;
  onPinCurrent: () => void;
  onSpaceUsage: () => void;
  revealPath: string | null;
  onRevealed: () => void;
}
interface FileFocusSnapshot {
  path: string;
  button: HTMLButtonElement;
  version: number;
}

export class FileBrowser extends Component<
  Props,
  { focusedPath: string | null },
  FileFocusSnapshot | null
> {
  state = { focusedPath: null as string | null };
  private browserRef = createRef<HTMLElement>();
  private focusVersion = 0;

  private trackFocus = (event: FocusEvent) => {
    const target = event.target;
    // Falling back to the document after removal is not a new focus owner.
    if (target instanceof Element && target !== document.body && target !== document.documentElement)
      this.focusVersion++;
    const path =
      target instanceof HTMLButtonElement &&
      target.matches(".file-select") && this.browserRef.current?.contains(target)
        ? target.closest<HTMLElement>("[data-file-path]")?.dataset.filePath ?? null
        : null;
    this.setState((previous) =>
      previous.focusedPath === path ? null : { focusedPath: path },
    );
  };

  componentDidMount() {
    document.addEventListener("focusin", this.trackFocus, true);
  }

  componentWillUnmount() {
    document.removeEventListener("focusin", this.trackFocus, true);
  }

  getSnapshotBeforeUpdate(previous: Props): FileFocusSnapshot | null {
    // Capture the actual owner before React can detach or move the button.
    // A remembered path alone could restore focus after a deliberate blur.
    if (
      previous.directoryEntries === this.props.directoryEntries ||
      previous.currentPath !== this.props.currentPath ||
      previous.view !== this.props.view ||
      previous.query !== this.props.query ||
      previous.sort !== this.props.sort ||
      previous.direction !== this.props.direction ||
      previous.hidden !== this.props.hidden
    )
      return null;
    const button = document.activeElement;
    if (
      !(button instanceof HTMLButtonElement) ||
      !button.matches(".file-select") ||
      !this.browserRef.current?.contains(button)
    )
      return null;
    const path = button.closest<HTMLElement>("[data-file-path]")?.dataset.filePath;
    return path ? { path, button, version: this.focusVersion } : null;
  }

  componentDidUpdate(
    _previous: Props,
    _state: { focusedPath: string | null },
    snapshot: FileFocusSnapshot | null,
  ) {
    if (!snapshot || snapshot.version !== this.focusVersion) return;
    const browser = this.browserRef.current;
    const active = document.activeElement;
    if (
      !browser ||
      active === snapshot.button ||
      (active && active !== document.body && active !== document.documentElement) ||
      document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"]')
    )
      return;
    const index = this.props.files.findIndex((file) => file.path === snapshot.path);
    const target =
      index < 0
        ? browser
        : browser.querySelector<HTMLButtonElement>(`[data-file-index="${index}"]`);
    // The child has already anchored the viewport. Recover only displaced
    // focus, without scrolling or selecting a replacement for a removed file.
    target?.focus({ preventScroll: true });
  }

  render() {
    return (
      <FileBrowserContents
        {...this.props}
        browserRef={this.browserRef}
        focusedPath={this.state.focusedPath}
      />
    );
  }
}

function FileBrowserContents({
  files,
  directoryEntries,
  view,
  showThumbnails,
  showKind,
  selected,
  cutPaths,
  busy,
  loading,
  query,
  sort,
  direction,
  onSort,
  onSelect,
  onOpen,
  onAction,
  onNew,
  onClearFilter,
  onClearSelection,
  onPasteFiles,
  canPaste,
  hidden,
  onToggleHidden,
  onViewChange,
  onTogglePreview,
  previewOpen,
  readOnly,
  onSelectMany,
  isPinned,
  currentPath,
  onPinCurrent,
  onSpaceUsage,
  revealPath,
  onRevealed,
  browserRef,
  focusedPath,
}: Props & {
  browserRef: RefObject<HTMLElement | null>;
  focusedPath: string | null;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const columns =
    view === "list" ? 1 : Math.max(1, Math.floor(((width || 800) - 24) / 104));
  const rowKey = useCallback(
    (index: number) => files[index * columns]?.path ?? index,
    [files, columns],
  );
  const focusedIndex = focusedPath === null
    ? -1
    : files.findIndex((file) => file.path === focusedPath);
  const focusedRow = focusedIndex < 0 ? -1 : Math.floor(focusedIndex / columns);
  const rangeExtractor = useCallback(
    (range: Range) => {
      const rows = defaultRangeExtractor(range);
      // A refresh can move the focused file beyond overscan. Keep its one row
      // mounted so focus and arrow navigation survive without moving the viewport.
      if (focusedRow >= 0 && focusedRow < range.count && !rows.includes(focusedRow)) {
        rows.push(focusedRow);
        rows.sort((a, b) => a - b);
      }
      return rows;
    },
    [focusedRow],
  );
  const virtualizer = useVirtualizer({
    count: Math.ceil(files.length / columns),
    getItemKey: rowKey,
    rangeExtractor,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => (view === "grid" ? 108 : 24),
    overscan: 4,
  });
  const viewport = useRef({ files, view, columns, query, sort, direction, top: 0 });
  useLayoutEffect(() => {
    const previous = viewport.current;
    const element = scrollRef.current;
    if (
      element && previous.top > 0 && previous.files !== files &&
      previous.view === view && previous.columns === columns &&
      previous.query === query && previous.sort === sort && previous.direction === direction
    ) {
      // Keep the first surviving visible item at its previous screen offset
      // when an external change inserts, removes, or reorders earlier rows.
      const height = view === "grid" ? 108 : 24;
      const inset = view === "grid" ? 12 : 4;
      const firstRow = Math.max(0, Math.floor((previous.top - inset) / height));
      const positions = new Map(files.map((file, index) => [file.path, index]));
      let top = previous.top;
      for (let index = firstRow * columns; index < previous.files.length; index++) {
        const next = positions.get(previous.files[index].path);
        if (next === undefined) continue;
        top += (Math.floor(next / columns) - Math.floor(index / columns)) * height;
        break;
      }
      element.scrollTop = Math.max(0, top);
    }
    viewport.current = {
      files, view, columns, query, sort, direction, top: element?.scrollTop ?? 0,
    };
  }, [files, view, columns, query, sort, direction]);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(entry.contentRect.width),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    virtualizer.measure();
  }, [view, columns, virtualizer]);
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    viewport.current.top = 0;
  }, [query]);
  useEffect(() => {
    if (!revealPath || !width || loading) return;
    const index = files.findIndex((file) => file.path === revealPath);
    if (index < 0) return;
    virtualizer.scrollToIndex(Math.floor(index / columns), { align: "auto" });
    const frame = requestAnimationFrame(() => {
      scrollRef.current?.querySelector<HTMLButtonElement>(`[data-file-index="${index}"]`)?.focus({ preventScroll: true });
      onRevealed();
    });
    return () => cancelAnimationFrame(frame);
  }, [revealPath, files, loading, columns, width, virtualizer, onRevealed]);
  function keyDown(event: KeyboardEvent, file: FileEntry, index: number) {
    let next = index;
    if (event.key === "ArrowRight" && view === "grid") next++;
    else if (event.key === "ArrowLeft" && view === "grid") next--;
    else if (event.key === "ArrowDown") next += columns;
    else if (event.key === "ArrowUp") next -= columns;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = files.length - 1;
    else if (event.key === "Enter") {
      event.preventDefault();
      onOpen(file);
      return;
    } else return;
    event.preventDefault();
    next = Math.min(files.length - 1, Math.max(0, next));
    onSelect(files[next], {
      shiftKey: event.shiftKey,
      metaKey: false,
      ctrlKey: false,
    });
    virtualizer.scrollToIndex(Math.floor(next / columns), { align: "auto" });
    requestAnimationFrame(() =>
      scrollRef.current
        ?.querySelector<HTMLButtonElement>(`[data-file-index="${next}"]`)
        ?.focus(),
    );
  }
  const rectangle = useRef<HTMLDivElement>(null);
  const lastDragSelection = useRef<Set<string>>(new Set());
  const dirty = useRef(false);
  const [contextFiles, setContextFiles] = useState<FileEntry[]>([]);
  const contextActions = useMemo(
    () => fileActionsFor(contextFiles, directoryEntries),
    [contextFiles, directoryEntries],
  );
  const drag = useRef<{
    pointer: number;
    x: number;
    y: number;
    clientX: number;
    clientY: number;
    base: Set<string>;
    active: boolean;
    initial: Set<string>;
  } | null>(null);
  const frame = useRef(0),
    suppressClick = useRef(false);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  function updateDrag() {
    const state = drag.current,
      element = scrollRef.current;
    if (!state || !element) return;
    const bounds = element.getBoundingClientRect();
    const x = Math.max(
      0,
      Math.min(element.clientWidth, state.clientX - bounds.left),
    );
    const y = Math.max(
      0,
      Math.min(
        Math.max(
          element.clientHeight,
          virtualizer.getTotalSize() + (view === "grid" ? 12 : 4),
        ),
        state.clientY - bounds.top + element.scrollTop,
      ),
    );
    if (!state.active && Math.hypot(x - state.x, y - state.y) < 4) return;
    state.active = true;
    const next = {
      x: Math.min(x, state.x),
      y: Math.min(y, state.y),
      width: Math.abs(x - state.x),
      height: Math.abs(y - state.y),
    };
    if (rectangle.current) {
      const style = rectangle.current.style;
      style.display = "block";
      style.left = `${next.x}px`;
      style.top = `${next.y}px`;
      style.width = `${next.width}px`;
      style.height = `${next.height}px`;
    }
    const chosen = new Set(state.base);
    const rowHeight = view === "grid" ? 108 : 24;
    const top = view === "grid" ? 12 : 4;
    const padding = view === "grid" ? 12 : 6;
    const gap = view === "grid" ? 8 : 0;
    const itemWidth =
      (element.clientWidth - padding * 2 - gap * (columns - 1)) / columns;
    const first = Math.max(0, Math.floor((next.y - top) / rowHeight));
    const last = Math.min(
      Math.ceil(files.length / columns) - 1,
      Math.floor((next.y + next.height - top) / rowHeight),
    );
    for (let row = first; row <= last; row++) {
      for (let column = 0; column < columns; column++) {
        const file = files[row * columns + column];
        if (!file) break;
        const left = padding + column * (itemWidth + gap),
          itemTop = top + row * rowHeight;
        if (
          left < next.x + next.width &&
          left + itemWidth > next.x &&
          itemTop < next.y + next.height &&
          itemTop + rowHeight - (view === "grid" ? 12 : 0) > next.y
        )
          chosen.add(file.path);
      }
    }
    const previous = lastDragSelection.current;
    if (
      previous.size !== chosen.size ||
      [...chosen].some((path) => !previous.has(path))
    ) {
      lastDragSelection.current = chosen;
      onSelectMany(chosen);
    }
  }
  function scrollDrag() {
    const element = scrollRef.current,
      state = drag.current;
    if (!element || !state) return;
    const bounds = element.getBoundingClientRect();
    const delta =
      state.clientY < bounds.top + 28
        ? -Math.min(18, (bounds.top + 28 - state.clientY) / 2)
        : state.clientY > bounds.bottom - 28
          ? Math.min(18, (state.clientY - bounds.bottom + 28) / 2)
          : 0;
    if (delta && state.active) {
      const previous = element.scrollTop;
      element.scrollTop += delta;
      if (element.scrollTop !== previous) dirty.current = true;
    }
    if (dirty.current) {
      dirty.current = false;
      updateDrag();
    }
    frame.current = requestAnimationFrame(scrollDrag);
  }
  function endDrag(cancelled = false) {
    const state = drag.current;
    if (!state) return;
    if (!cancelled && dirty.current) updateDrag();
    if (cancelled) onSelectMany(state.initial);
    suppressClick.current = state.active;
    drag.current = null;
    cancelAnimationFrame(frame.current);
    if (rectangle.current) rectangle.current.style.display = "none";
    dirty.current = false;
    window.setTimeout(() => {
      suppressClick.current = false;
    }, 0);
  }
  const selectedFiles = files.filter((file) => selected.has(file.path));
  function renderFile(file: FileEntry, index: number) {
    const isSelected = selected.has(file.path);
    return (
      <div
        key={file.path}
        data-file-path={file.path}
        className={`file-item ${view === "grid" ? "file-tile" : "file-row"} ${isSelected ? "is-selected" : ""} ${index % 2 === 0 ? "even-row" : ""} ${cutPaths.has(file.path) ? "is-cut" : ""}`}
      >
        <button
          className="file-select"
          data-file-index={index}
          tabIndex={
            selected.size ? (isSelected ? 0 : -1) : index === 0 ? 0 : -1
          }
          aria-label={file.name}
          aria-pressed={isSelected}
          onClick={(event) => onSelect(file, event)}
          onDoubleClick={() => onOpen(file)}
          onKeyDown={(event) => keyDown(event, file, index)}
        >
          {view === "grid" ? (
            <>
              {showThumbnails && <Thumbnail file={file} />}
              <div className="file-caption">
                <span className="file-name" title={file.name}>
                  {file.name}
                </span>
              </div>
            </>
          ) : (
            <>
              <span className="row-name">
                <FileIcon kind={file.kind} size={16} />
                <span title={file.name}>{file.name}</span>
                {file.isSymlink && (
                  <span title="Symbolic link" aria-label="Symbolic link">
                    <Link size={12} />
                  </span>
                )}
              </span>
              <span className="row-modified">{formatDate(file.modified)}</span>
              <span className="row-size">
                {file.kind === "folder" ? "—" : formatSize(file.size)}
              </span>
              <span className="row-type">{fileType(file)}</span>
            </>
          )}
        </button>
      </div>
    );
  }
  return (
    <Context.Root>
      <Context.Trigger asChild>
        <section
          ref={browserRef}
          className={`file-browser${showKind ? " show-kind" : ""}`}
          aria-label="Files"
          onContextMenu={(event) => {
            const location = (event.target as HTMLElement).closest<HTMLElement>(
              "[data-file-path]",
            )?.dataset.filePath;
            const file = files.find((item) => item.path === location);
            if (!file) {
              setContextFiles([]);
              return;
            }
            const chosen = selected.has(file.path) ? selectedFiles : [file];
            setContextFiles(chosen);
            if (!selected.has(file.path))
              onSelect(file, {
                shiftKey: false,
                ctrlKey: false,
                metaKey: false,
              });
          }}
          onKeyDownCapture={(event) => {
            if (event.key === "Escape" && drag.current) {
              event.preventDefault();
              event.stopPropagation();
              endDrag(true);
            }
          }}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget || !files.length) return;
            if (
              [
                "ArrowDown",
                "ArrowUp",
                "ArrowRight",
                "ArrowLeft",
                "Home",
                "End",
              ].includes(event.key)
            ) {
              event.preventDefault();
              const index = event.key === "End" ? files.length - 1 : 0;
              onSelect(files[index], {
                shiftKey: false,
                ctrlKey: false,
                metaKey: false,
              });
              virtualizer.scrollToIndex(Math.floor(index / columns));
              requestAnimationFrame(() =>
                scrollRef.current
                  ?.querySelector<HTMLButtonElement>(
                    `[data-file-index="${index}"]`,
                  )
                  ?.focus(),
              );
            }
          }}
        >
          {view === "list" && (
            <div className="list-heading">
              {(["name", "modified", "size", "type"] as SortBy[]).map(
                (column) => (
                  <button
                    key={column}
                    className={`heading-${column}`}
                    onClick={() => onSort(column)}
                  >
                    {
                      {
                        name: "Name",
                        modified: "Date Modified",
                        size: "Size",
                        type: "Kind",
                      }[column]
                    }
                    {sort === column &&
                      (direction === "asc" ? (
                        <ArrowUp size={12} />
                      ) : (
                        <ArrowDown size={12} />
                      ))}
                  </button>
                ),
              )}
            </div>
          )}
          <div
            className="file-scroll"
            ref={scrollRef}
            onScroll={(event) => { viewport.current.top = event.currentTarget.scrollTop; }}
            onPointerDown={(event) => {
              if (
                event.button !== 0 ||
                event.pointerType === "touch" ||
                loading ||
                (event.target as HTMLElement).closest(
                  "button,a,input,.file-item",
                )
              )
                return;
              const bounds = event.currentTarget.getBoundingClientRect();
              if (
                event.clientX - bounds.left >=
                event.currentTarget.clientWidth
              )
                return;
              event.preventDefault();
              event.currentTarget
                .closest<HTMLElement>(".file-browser")
                ?.focus();
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = {
                pointer: event.pointerId,
                x: event.clientX - bounds.left,
                y: event.clientY - bounds.top + event.currentTarget.scrollTop,
                clientX: event.clientX,
                clientY: event.clientY,
                base:
                  event.ctrlKey || event.metaKey || event.shiftKey
                    ? new Set(selected)
                    : new Set(),
                initial: new Set(selected),
                active: false,
              };
              lastDragSelection.current = new Set(selected);
              dirty.current = false;
              frame.current = requestAnimationFrame(scrollDrag);
            }}
            onPointerMove={(event) => {
              if (drag.current?.pointer !== event.pointerId) return;
              drag.current.clientX = event.clientX;
              drag.current.clientY = event.clientY;
              dirty.current = true;
            }}
            onPointerUp={() => endDrag()}
            onPointerCancel={() => endDrag(true)}
            onLostPointerCapture={() => {
              if (drag.current) endDrag(true);
            }}
            onClickCapture={(event) => {
              if (suppressClick.current) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
            onClick={(event) => {
              if (event.target === event.currentTarget) onClearSelection();
            }}
          >
            <div
              ref={rectangle}
              className="selection-rectangle"
              aria-hidden="true"
              style={{ display: "none" }}
            />
            {loading && files.length === 0 ? (
              <div className="skeleton-grid">
                {Array.from({ length: 12 }, (_, i) => (
                  <div className="file-skeleton" key={i}>
                    <div />
                    <span />
                    <span />
                  </div>
                ))}
              </div>
            ) : files.length === 0 ? (
              <div className="empty-state">
                {query ? (
                  <SearchX size={36} strokeWidth={1.25} />
                ) : (
                  <FolderOpen size={42} strokeWidth={1.25} />
                )}
                <h2>{query ? "No matching files" : "Empty folder"}</h2>
                <p>
                  {query
                    ? `No filenames match “${query}” in this folder.`
                    : "No items."}
                </p>
                {query ? (
                  <Button variant="outline" onClick={onClearFilter}>
                    Clear filter
                  </Button>
                ) : (
                  <Button variant="outline" onClick={onNew} disabled={readOnly}>
                    <FolderPlus size={16} />
                    New folder
                  </Button>
                )}
              </div>
            ) : (
              <div
                className={`virtual-files virtual-${view}`}
                style={{ height: virtualizer.getTotalSize() }}
                onClick={(event) => {
                  if (event.target === event.currentTarget) onClearSelection();
                }}
              >
                {virtualizer.getVirtualItems().map((row) => (
                  <div
                    className="virtual-row"
                    onClick={(event) => {
                      if (event.target === event.currentTarget)
                        onClearSelection();
                    }}
                    key={row.key}
                    style={{
                      transform: `translateY(${row.start}px)`,
                      height: row.size,
                      gridTemplateColumns: `repeat(${columns}, minmax(0,1fr))`,
                    }}
                  >
                    {files
                      .slice(row.index * columns, (row.index + 1) * columns)
                      .map((file, index) =>
                        renderFile(file, row.index * columns + index),
                      )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </Context.Trigger>
      <Context.Portal>
        <Context.Content
          className="menu"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            requestAnimationFrame(() => {
              if (!document.querySelector('[role="dialog"]'))
                scrollRef.current
                  ?.closest<HTMLElement>(".file-browser")
                  ?.focus();
            });
          }}
        >
          {contextFiles.length ? (
            contextActions.map(
              ({ id, label, icon: Icon, shortcut, divider }) =>
                id === "open-with" ? (
                  <OpenWithSubmenu
                    key={id}
                    file={contextFiles[0]}
                    kind="context"
                    disabled={fileActionDisabled(id, contextFiles, readOnly, busy)}
                  />
                ) : (
                  <Context.Item
                    key={id}
                    className={`menu-item ${divider ? "menu-group-start" : ""} ${id === "trash" ? "menu-danger" : ""}`}
                    disabled={fileActionDisabled(id, contextFiles, readOnly, busy)}
                    onSelect={() => onAction(id, contextFiles)}
                  >
                    <Icon size={15} />
                    <span className={id === "extract" ? "archive-destination" : undefined}>
                      {id === "pin" && isPinned(contextFiles[0].path)
                        ? "Unpin folder"
                        : label}
                    </span>
                    {shortcut && <span className="menu-key">{shortcut}</span>}
                  </Context.Item>
                ),
            )
          ) : (
            <>
              <Context.Item
                className="menu-item"
                disabled={busy || readOnly}
                onSelect={onNew}
              >
                <FolderPlus size={15} />
                <span>New folder</span>
              </Context.Item>
              <Context.Item
                className="menu-item"
                disabled={busy || readOnly || !canPaste}
                onSelect={onPasteFiles}
              >
                <Clipboard size={15} />
                <span>Paste Frost files</span>
              </Context.Item>
              <Context.Item
                className="menu-item"
                onSelect={onPinCurrent}
                disabled={loading}
              >
                <Star size={15} />
                <span>
                  {isPinned(currentPath) ? "Unpin folder" : "Pin folder"}
                </span>
              </Context.Item>
              <Context.Separator className="menu-separator" />
              <Context.Item className="menu-item" disabled={loading} onSelect={onSpaceUsage}>
                <HardDrive size={15} />
                <span>Show space usage</span>
              </Context.Item>
              <Context.Item
                className="menu-item"
                onSelect={() => onViewChange(view === "list" ? "grid" : "list")}
              >
                {view === "list" ? (
                  <LayoutGrid size={15} />
                ) : (
                  <List size={15} />
                )}
                <span>
                  {view === "list" ? "View as icons" : "View as list"}
                </span>
              </Context.Item>
              <Context.Item className="menu-item" onSelect={onTogglePreview}>
                <Info size={15} />
                <span>{previewOpen ? "Hide inspector" : "Show inspector"}</span>
              </Context.Item>
              <Context.CheckboxItem
                className="menu-item"
                checked={hidden}
                onCheckedChange={onToggleHidden}
              >
                <Eye size={15} />
                <span>Show hidden files</span>
                <Context.ItemIndicator>
                  <Check size={14} />
                </Context.ItemIndicator>
              </Context.CheckboxItem>
            </>
          )}
        </Context.Content>
      </Context.Portal>
    </Context.Root>
  );
}
