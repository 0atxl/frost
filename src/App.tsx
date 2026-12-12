import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import * as Dropdown from "@radix-ui/react-dropdown-menu";
import {
  Ellipsis,
  HardDrive,
  LockKeyhole,
  FileText,
  Info,
  Monitor,
  ArrowRight,
  ArrowUp,
  Bookmark,
  BookmarkPlus,
  Check,
  ChartPie,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clipboard,
  Download,
  Eye,
  Folder,
  FolderOpen,
  FolderPlus,
  House,
  Image,
  Keyboard,
  ListFilter,
  LoaderCircle,
  Moon,
  PanelLeft,
  Pencil,
  RefreshCw,
  Search,
  Snowflake,
  Star,
  Sun,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { Toaster } from "sonner";
import { toast } from "./components/ui/notifications";
import topbar from "topbar";
import type {
  DeletionTarget,
  DirectoryListing,
  Device,
  FileEntry,
  OperationResult,
  Session,
  TrashEntry,
} from "../shared/types";
import { api, shelfRequestLimits } from "./lib/api";
import {
  cn,
  formatDate,
  readStorage,
  shortenPath,
  sortFiles,
  writeStorage,
  type SortBy,
} from "./lib/utils";
import { Button } from "./components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./components/ui/dialog";
import { Tip, TooltipProvider } from "./components/ui/tooltip";
import {
  fileActionsFor,
  fileActionDisabled,
  FileBrowser,
  type FileAction,
} from "./components/file-browser";
import { Preview } from "./components/preview";
import { QuickView } from "./components/quick-view";
import { Miniplayer } from "./components/miniplayer";
import { ConversionDialog } from "./components/conversion-dialog";
import { FileEditor, type DraftMemory } from "./components/file-editor";
import { ChangeKey } from "./components/change-key";
import { OpenWithSubmenu } from "./components/open-with";
import { ViewOptions } from "./components/view-options";
import { FindPanel } from "./components/find-panel";
import { Operations } from "./lib/operations";
import { OperationActivity, OperationDetails, OperationStatus, TransferConflictDialog } from "./components/operation-activity";
import { FolderMap, type MapLocation } from "./components/folder-map";
import { SpaceUsagePane, UsageStatus } from "./components/space-usage";
import { useSpaceUsage } from "./lib/use-space-usage";
import { useFolderRefresh } from "./lib/use-folder-refresh";
import { useCollections } from "./lib/use-collections";
import { CollectionDialog, CollectionsPane, type CollectionAction } from "./components/collections";
import { FileShelf, type ShelfEntry } from "./components/file-shelf";
import type { UsageItem } from "../shared/space-usage";

interface Pin {
  name: string;
  path: string;
}
interface EditDialog {
  type: "folder" | "rename" | "move";
  files: FileEntry[];
  value: string;
}
interface DeletionDialog {
  permanent: boolean;
  items: { path: string; name: string; deletionIdentity?: string }[];
  errors?: OperationResult["errors"];
}
interface ClipboardState {
  id: string;
  mode: "copy" | "move";
  files: FileEntry[];
}
const placeIcons: Record<string, typeof House> = {
  Home: House,
  Downloads: Download,
  Documents: Folder,
  Pictures: Image,
  Projects: Folder,
};

function focusFileList() {
  requestAnimationFrame(() => document.querySelector<HTMLElement>(".file-browser")?.focus({ preventScroll: true }));
}

function withinFolder(folder: string, target: string) {
  return target === folder || target.startsWith(folder === "/" ? "/" : folder + "/");
}

function isEditable(target: EventTarget | null) {
  return target instanceof HTMLElement &&
    (target.isContentEditable || !!target.closest("input,textarea,select,[role='textbox']"));
}

export function App({
  draftMemory,
  onLock,
  idleMinutes,
  onIdleChange,
}: {
  draftMemory: DraftMemory;
  onLock: () => Promise<void>;
  idleMinutes: number;
  onIdleChange: (minutes: number) => Promise<void>;
}) {
  const [operations] = useState(() => new Operations());
  const transferRequest = useRef<AbortController | null>(null);
  useEffect(() => () => transferRequest.current?.abort(), []);
  const usage = useSpaceUsage();
  const [map, setMap] = useState<MapLocation | null>(null);
  const analyzing = !!usage.view || !!map;
  const [revealPath, setRevealPath] = useState<string | null>(null);
  const [revealedHiddenFolder, setRevealedHiddenFolder] = useState<string | null>(null);
  const onRevealed = useCallback(() => setRevealPath(null), []);
  useEffect(() => {
    operations.activate();
    return operations.dispose;
  }, [operations]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [deviceError, setDeviceError] = useState(false);
  const [purgeItems, setPurgeItems] = useState<TrashEntry[] | null>(null);
  const [purgeError, setPurgeError] = useState("");
  const [deletion, setDeletion] = useState<DeletionDialog | null>(null);
  const deletionOrigin = useRef<HTMLElement | null>(null);
  const cancelDeletion = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (deletion?.errors) cancelDeletion.current?.focus({ preventScroll: true });
  }, [deletion?.errors]);
  const changes = useRef<BroadcastChannel | null>(null);
  const [session, setSession] = useState<Session | null>(null),
    [bootError, setBootError] = useState("");
  const [path, setPath] = useState(""),
    [listing, setListing] = useState<DirectoryListing | null>(null),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true),
    [revision, setRevision] = useState(0);
  const [refreshError, setRefreshError] = useState("");
  const [query, setQuery] = useState(""),
    [selected, setSelected] = useState<Set<string>>(new Set()),
    [view, setView] = useState<"grid" | "list">(() =>
      readStorage("frost:layout-view", "list"),
    );
  const [showKind, setShowKind] = useState(() =>
    readStorage("frost:show-kind", false),
  );
  const [sort, setSort] = useState<SortBy>(() =>
      readStorage("frost:sort", "name"),
    ),
    [direction, setDirection] = useState<"asc" | "desc">(() =>
      readStorage("frost:direction", "asc"),
    );
  const [sidebar, setSidebar] = useState(() =>
      readStorage("frost:layout-sidebar", window.innerWidth > 600),
    ),
    [preview, setPreview] = useState(() => readStorage("frost:preview", false)),
    [hidden, setHidden] = useState(() => readStorage("frost:hidden", false));
  const [theme, setTheme] = useState<"system" | "dark" | "light">(() =>
      readStorage("frost:theme", "system"),
    ),
    [effectiveTheme, setEffectiveTheme] = useState<"dark" | "light">("dark");
  const [pins, setPins] = useState<Pin[]>(() => readStorage("frost:pins", [])),
    [clipboard, setClipboard] = useState<ClipboardState | null>(null),
    [busy, setBusy] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [changeKey, setChangeKey] = useState(false);
  const [findLine, setFindLine] = useState<{
    path: string;
    line: number;
  } | null>(null);
  const [actionsPage, setActionsPage] = useState<
    "main" | "selection" | "appearance" | "lock"
  >("main");
  const [editingPath, setEditingPath] = useState(false),
    [pathInput, setPathInput] = useState(""),
    [quickLook, setQuickLook] = useState<FileEntry | null>(null),
    [editDialog, setEditDialog] = useState<EditDialog | null>(null),
    [dialogError, setDialogError] = useState(""),
    [shortcuts, setShortcuts] = useState(false);
  const [showTrash, setShowTrash] = useState(false),
    [trash, setTrash] = useState<TrashEntry[]>([]),
    [trashLoading, setTrashLoading] = useState(false),
    [trashError, setTrashError] = useState("");
  const [showCollections, setShowCollections] = useState(false);
  const [shelf, setShelf] = useState(() => new Map<string, ShelfEntry>());
  const [shelfOpen, setShelfOpen] = useState(false);
  const [collectionAction, setCollectionAction] = useState<CollectionAction | null>(null);
  const [conversion, setConversion] = useState<{ files: FileEntry[]; clean: boolean; readOnly: boolean } | null>(null);
  const [editor, setEditor] = useState<FileEntry | null>(() => draftMemory.current?.file ?? null);
  const browsingFiles = !showTrash && !showCollections && !analyzing;
  const shelfDestination = browsingFiles && listing && !listing.readOnly ? listing.path : undefined;
  const { transferTooLarge, zipTooLarge } = useMemo(
    () => shelfRequestLimits([...shelf.keys()], shelfDestination ?? "", [...shelf.values()].map((file) => file.deletionIdentity ?? "")),
    [shelf, shelfDestination],
  );
  const collections = useCollections(
    !!session && (showCollections || collectionAction?.type === "add"),
    showCollections,
    revision,
  );
  const [previewWidth, setPreviewWidth] = useState(() =>
    readStorage("frost:inspector-width", 280),
  );
  const [navIndex, setNavIndex] = useState(0),
    [navLength, setNavLength] = useState(1);
  const history = useRef<string[]>([]),
    pathRef = useRef<HTMLInputElement>(null),
    searchRef = useRef<HTMLInputElement>(null),
    lastSelected = useRef<string | null>(null),
    pendingSelection = useRef<{ path: string; name: string; deletionIdentity?: string; reveal?: boolean; waitForEntry?: boolean } | null>(null);
  const listedPath = listing?.path;
  const browserView = useRef<{ directory: string } | null>(null);
  useLayoutEffect(() => {
    if (!browsingFiles || !listedPath) return;
    browserView.current = { directory: listedPath };
    return () => {
      browserView.current = null;
      if (pendingSelection.current?.waitForEntry) pendingSelection.current = null;
    };
  }, [path, browsingFiles, listedPath]);
  const currentPath = listing?.path || path;
  const toolbarPath = map?.root ?? usage.view?.path ?? currentPath;
  const listHidden = hidden || revealedHiddenFolder === path || revealedHiddenFolder === currentPath;
  const crumbsRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (crumbsRef.current)
      crumbsRef.current.scrollLeft = crumbsRef.current.scrollWidth;
  }, [toolbarPath, editingPath, showTrash]);

  useEffect(() => {
    let active = true;
    api
      .session()
      .then((data) => {
        if (!active) return;
        setSession(data);
        const initial =
          new URLSearchParams(window.location.search).get("path") ||
          data.initialPath;
        history.current = [initial];
        window.history.replaceState(
          { frostIndex: 0 },
          "",
          `?${new URLSearchParams({ path: initial })}`,
        );
        setPath(initial);
      })
      .catch((e) => {
        if (active) setBootError(e.message);
      });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const result =
        theme === "system" ? (media.matches ? "dark" : "light") : theme;
      document.documentElement.dataset.theme = result;
      setEffectiveTheme(result);
    };
    apply();
    media.addEventListener("change", apply);
    writeStorage("frost:theme", theme);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
  useEffect(() => {
    writeStorage("frost:layout-view", view);
    writeStorage("frost:show-kind", showKind);
    writeStorage("frost:sort", sort);
    writeStorage("frost:direction", direction);
    writeStorage("frost:layout-sidebar", sidebar);
    writeStorage("frost:preview", preview);
    writeStorage("frost:hidden", hidden);
    writeStorage("frost:pins", pins);
    writeStorage("frost:inspector-width", previewWidth);
  }, [
    view,
    showKind,
    sort,
    direction,
    sidebar,
    preview,
    hidden,
    pins,
    previewWidth,
  ]);
  const folderRefresh = useFolderRefresh({
    path: session ? path : "",
    hidden: listHidden,
    enabled: browsingFiles,
    paused: !!busy || !!editDialog || !!deletion || !!collectionAction || editingPath || !!purgeItems || changeKey,
    revision,
    onStart: () => {
      if (!listing) {
        setLoading(true);
        setError("");
      }
    },
    onListing: (data, current) => {
      const identities = new Map(data.entries.map((file) => [file.path, file.deletionIdentity]));
      const pending = pendingSelection.current;
      // A listing requested before the screenshot write may still arrive first.
      const reveal = pending?.waitForEntry && !identities.has(pending.path) ? null : pending;
      setListing((previous) => current() ? data : previous);
      setLoading(false);
      setError("");
      setRefreshError("");
      if (reveal) pendingSelection.current = null;
      if (reveal && identities.has(reveal.path) && (!reveal.deletionIdentity || identities.get(reveal.path) === reveal.deletionIdentity)) {
        setSelected((previous) => current() ? new Set([reveal.path]) : previous);
        lastSelected.current = reveal.path;
        if (reveal.reveal) setRevealPath(reveal.path);
        setQuery((filter) =>
          !current() || reveal.name.toLocaleLowerCase().includes(filter.toLocaleLowerCase())
            ? filter
            : "",
        );
      } else {
        if (reveal?.reveal) toast.error("This item is no longer in the folder.");
        const previousIdentities = new Map(listing?.entries.map((file) => [file.path, file.deletionIdentity]));
        const survivingPaths = new Set(data.entries.filter((file) => file.deletionIdentity &&
          file.deletionIdentity === previousIdentities.get(file.path)).map((file) => file.path));
        setSelected((previous) => {
          if (!current()) return previous;
          const surviving = [...previous].filter((entry) => survivingPaths.has(entry));
          return surviving.length === previous.size ? previous : new Set(surviving);
        });
        if (lastSelected.current && !survivingPaths.has(lastSelected.current))
          lastSelected.current = null;
      }
      writeStorage("frost:last-path", data.path);
      setPathInput(data.path);
      document.title = `${data.path.split("/").pop() || "Files"} · Frost`;
      window.history.replaceState(
        { ...window.history.state, frostIndex: window.history.state?.frostIndex ?? navIndex },
        "",
        `?${new URLSearchParams({ path: data.path })}`,
      );
    },
    onError: (message) => {
      setLoading(false);
      if (listing) setRefreshError(message);
      else setError(message);
    },
  });
  useEffect(() => {
    const pop = (event: PopStateEvent) => {
      const next = new URLSearchParams(window.location.search).get("path");
      if (!next) return;
      const root = event.state?.frostUsage;
      setMap(event.state?.frostMap ?? null);
      if (typeof root === "string" && !event.state?.frostMap) usage.open(root);
      else usage.close();
      setNavIndex(Number(event.state?.frostIndex) || 0);
      setShowTrash(false);
      setShowCollections(false);
      setQuickLook(null);
      setEditingPath(false);
      if (listing && next === currentPath) {
        if (!root) focusFileList();
        return;
      }
      if (pendingSelection.current?.reveal) pendingSelection.current = null;
      setRevealedHiddenFolder(null);
      setRevealPath(null);
      setPath(next);
      setListing(null);
      setRefreshError("");
      setSelected(new Set());
      setQuery("");
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, [usage.close, usage.open, currentPath, listing]);
  useEffect(() => {
    const focus = () => {
      if (showTrash && !busy && !editDialog) setRevision((r) => r + 1);
    };
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [busy, editDialog, showTrash]);
  const loadTrash = useCallback(async () => {
    setTrashLoading(true);
    setTrashError("");
    try {
      setTrash(await api.listTrash());
    } catch (e) {
      setTrashError((e as Error).message);
    } finally {
      setTrashLoading(false);
    }
  }, []);
  useEffect(() => {
    if (showTrash) void loadTrash();
  }, [showTrash, loadTrash, revision]);
  useEffect(() => {
    const channel = new BroadcastChannel("frost:files");
    changes.current = channel;
    channel.onmessage = () => setRevision((value) => value + 1);
    return () => {
      changes.current = null;
      channel.close();
    };
  }, []);
  useEffect(() => {
    if (!session) return;
    let active = true,
      pending = false;
    const load = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const result = await api.devices();
        if (active) {
          setDevices(result);
          setDeviceError(false);
        }
      } catch {
        if (active) setDeviceError(true);
      } finally {
        pending = false;
      }
    };
    void load();
    const timer = window.setInterval(load, 8000);
    window.addEventListener("focus", load);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", load);
    };
  }, [session]);
  useEffect(() => {
    topbar.config({
      barThickness: 2,
      barColors: { 0: effectiveTheme === "dark" ? "#4b9bff" : "#0a64f0" },
      shadowBlur: 0,
      className: "frost-loading-bar",
    });
    if (loading || trashLoading) topbar.show(300);
    else topbar.hide();
    return () => topbar.hide();
  }, [loading, trashLoading, effectiveTheme]);
  const refresh = () => {
    setRevision((r) => r + 1);
    changes.current?.postMessage("changed");
  };
  const go = useCallback(
    (destination: string) => {
      if (!destination.trim() || !session) return;
      const next = destination.startsWith("/") ? destination : destination.trim();
      const leavingUsage = !!window.history.state?.frostUsage;
      usage.close();
      setMap(null);
      if (pendingSelection.current?.reveal) pendingSelection.current = null;
      setRevealPath(null);
      setRevealedHiddenFolder(null);
      setShowTrash(false);
      setShowCollections(false);
      setEditingPath(false);
      if (window.innerWidth <= 600) setSidebar(false);
      setQuickLook(null);
      setSelected(new Set());
      setQuery("");
      lastSelected.current = null;
      if (
        next === currentPath ||
        next === shortenPath(currentPath, session.home)
      ) {
        if (leavingUsage) window.history.back();
        setRevision((r) => r + 1);
        return;
      }
      // Reveal and sidebar navigation consume the temporary analysis entry.
      const index = leavingUsage ? navIndex : navIndex + 1;
      history.current = history.current.slice(0, index);
      history.current.push(next);
      setNavIndex(index);
      setNavLength(history.current.length);
      window.history[leavingUsage ? "replaceState" : "pushState"](
        { frostIndex: index },
        "",
        `?${new URLSearchParams({ path: next })}`,
      );
      setListing(null);
      setRefreshError("");
      setPath(next);
      setPathInput(next);
    },
    [session, currentPath, navIndex, usage.close],
  );
  const visible = useMemo(
    () =>
      sortFiles(
        (listing?.entries || []).filter((file) =>
          file.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
        ),
        sort,
        direction,
      ),
    [listing, query, sort, direction],
  );
  // Both explorers share a temporary history entry above the preserved file list.
  function explore(root: string, location?: MapLocation) {
    setMap(location ?? null);
    if (!location) usage.open(root);
    const state = { frostUsage: root, frostMap: location };
    if (window.history.state?.frostUsage) {
      window.history.replaceState({ ...state, frostIndex: navIndex }, "");
      return;
    }
    const index = navIndex + 1;
    history.current = [...history.current.slice(0, index), currentPath];
    setNavIndex(index);
    setNavLength(history.current.length);
    window.history.pushState({ frostIndex: index, ...state }, "",
      `?${new URLSearchParams({ path: currentPath })}`);
  }
  function openSpaceUsage(root: string) {
    explore(root);
  }
  function openMap(root: string, target?: Pick<UsageItem,"path"|"deletionIdentity">) {
    explore(root, { root, target: target?.path, identity: target?.deletionIdentity });
  }
  function showTrashFolder() {
    setMap(null);
    if (window.history.state?.frostUsage)
      window.history.replaceState({ frostIndex: navIndex }, "");
    usage.close();
    setShowCollections(false);
    setQuickLook(null);
    setShowTrash(true);
  }
  function openCollections() {
    setMap(null);
    if (window.history.state?.frostUsage)
      window.history.replaceState({ frostIndex: navIndex }, "");
    usage.close();
    setShowTrash(false);
    setQuickLook(null);
    setEditingPath(false);
    setActionsPage("main");
    setShowCollections(true);
    document.title = "Collections · Frost";
    if (window.innerWidth <= 600) setSidebar(false);
  }
  function closeCollections() {
    setQuickLook(null);
    setShowCollections(false);
    focusFileList();
  }
  function returnToFiles() {
    setMap(null);
    usage.close();
    if (window.history.state?.frostUsage) window.history.back();
    else focusFileList();
  }
  function revealItem(target: string, name: string, deletionIdentity?: string) {
    const parent = target.slice(0, target.lastIndexOf("/")) || "/";
    go(parent);
    pendingSelection.current = { path: target, name, deletionIdentity, reveal: true };
    if (!hidden && name.startsWith(".")) setRevealedHiddenFolder(parent);
  }
  function changeHidden(value: boolean) {
    setRevealedHiddenFolder(null);
    setHidden(value);
  }
  const selectedFiles = useMemo(
    () => browsingFiles ? listing?.entries.filter((file) => selected.has(file.path)) || [] : [],
    [browsingFiles, listing, selected],
  );
  const collectionReferences = collections.visibleReferences;
  const quickViewFiles = useMemo(() => analyzing ? [] : showCollections
    ? collectionReferences?.flatMap((item) => item.status === "available" ? [item.file] : []) ?? []
    : visible.filter((file) => file.kind !== "folder"), [analyzing, showCollections, collectionReferences, visible]);
  const focusedFile = selectedFiles.length === 1 ? selectedFiles[0] : null;
  const cutPaths = useMemo(
    () =>
      new Set(
        clipboard?.mode === "move"
          ? clipboard.files.map((file) => file.path)
          : [],
      ),
    [clipboard],
  );
  const pinned = pins.some((pin) => pin.path === currentPath);
  function toggleFolderPin(folderPath: string) {
    const wasPinned = pins.some((pin) => pin.path === folderPath);
    setPins((old) =>
      old.some((pin) => pin.path === folderPath)
        ? old.filter((pin) => pin.path !== folderPath)
        : [
            ...old,
            {
              name: folderPath.split("/").filter(Boolean).pop() || "Filesystem",
              path: folderPath,
            },
          ],
    );
    toast(wasPinned ? "Folder unpinned" : "Folder pinned");
  }
  function togglePin() {
    if (listing) toggleFolderPin(currentPath);
  }
  function select(
    file: FileEntry,
    event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean },
  ) {
    setSelected((prev) => {
      if (event.shiftKey && lastSelected.current) {
        const start = visible.findIndex((f) => f.path === lastSelected.current),
          end = visible.findIndex((f) => f.path === file.path);
        if (start >= 0 && end >= 0)
          return new Set(
            visible
              .slice(Math.min(start, end), Math.max(start, end) + 1)
              .map((f) => f.path),
          );
      }
      if (event.metaKey || event.ctrlKey) {
        const next = new Set(prev);
        next.has(file.path) ? next.delete(file.path) : next.add(file.path);
        return next;
      }
      return new Set([file.path]);
    });
    if (!event.shiftKey) lastSelected.current = file.path;
  }
  function open(file: FileEntry) {
    if (!file.accessible) {
      toast.error("This item is unavailable or outside the allowed folders.");
      return;
    }
    if (file.kind === "folder") go(file.path);
    else {
      setFindLine(null);
      setQuickLook(file);
    }
  }
  async function copyPath(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.success("Path copied");
    } catch {
      toast.error("Your browser could not copy the path.", {
        description: value,
        duration: 8000,
      });
    }
  }
  function beginEdit(
    type: EditDialog["type"],
    files: FileEntry[] = selectedFiles,
  ) {
    if (busy || !browsingFiles) return;
    if (
      type === "folder"
        ? listing?.readOnly
        : fileActionDisabled(type, files, listing?.readOnly)
    )
      return;
    setDialogError("");
    setEditDialog({
      type,
      files,
      value:
        type === "rename"
          ? files[0]?.name || ""
          : type === "move"
            ? currentPath
            : "",
    });
  }
  function handleAction(action: FileAction, files = selectedFiles) {
    if (!browsingFiles || !files.length || fileActionDisabled(action, files, listing?.readOnly, !!busy))
      return;
    if (action === "convert" || action === "remove-metadata") {
      setConversion({ files: sortFiles(files, sort, direction), clean: action === "remove-metadata", readOnly: listing?.readOnly ?? true });
      return;
    }
    if (action === "add-to-shelf") {
      const additions = files.filter((file) => file.kind !== "folder" && !shelf.has(file.path));
      if (!additions.length) {
        toast("Already on the shelf");
        return;
      }
      setShelf((current) => {
        const next = new Map(current);
        for (const { name, path, kind, deletionIdentity } of additions) {
          if (!next.has(path)) next.set(path, { name, path, kind, deletionIdentity });
        }
        return next;
      });
      toast.success(`Added ${additions.length} ${additions.length === 1 ? "file" : "files"} to the shelf`);
      return;
    }
    if (action === "add-to-collection") {
      setCollectionAction({ type: "add", paths: files.filter((file) => file.kind !== "folder").map((file) => file.path) });
      return;
    }
    const file = files[0];
    if (action === "folder-map") openMap(file.path);
    if (action === "space-usage") openSpaceUsage(file.path);
    if (action === "compress" || action === "extract") {
      void archive(action, files.map((file) => file.path));
      return;
    }
    if (action === "pin") toggleFolderPin(file.path);
    if (action === "open") go(file.path);
    if (action === "preview") {
      setFindLine(null);
      setQuickLook(file);
    }
    if (action === "new-tab")
      window.open(
        `/?${new URLSearchParams({ path: file.path })}`,
        "_blank",
        "noopener,noreferrer",
      );
    if (action === "external")
      void api
        .openExternal(file.path)
        .catch((error) => toast.error(error.message));
    if (action === "info") {
      setSelected(new Set([file.path]));
      setPreview(true);
    }
    if (action === "rename") beginEdit("rename", files);
    if (action === "move") beginEdit("move", files);
    if (action === "trash") beginDeletion(files, false);
    if (action === "copy" || action === "cut") {
      setClipboard({ id: crypto.randomUUID(), mode: action === "cut" ? "move" : "copy", files });
      toast(
        `${files.length} ${files.length === 1 ? "item" : "items"} ready to ${action === "cut" ? "move" : "copy"}`,
        { description: "Open the destination folder and paste." },
      );
    }
    if (action === "copy-path")
      void copyPath(files.map((f) => f.path).join("\n"));
  }

  async function archive(action: "compress" | "extract", paths: string[], destination?: string) {
    setBusy(action === "compress" ? "Creating ZIP" : "Extracting archive");
    const activity = operations.start(action, paths, destination ?? currentPath);
    try {
      const result =
        action === "compress"
          ? await api.compress(paths, activity.onProgress, destination, destination ? paths.map(path => shelf.get(path)?.deletionIdentity ?? "") : undefined)
          : await api.extract(paths[0], activity.onProgress);
      if (browserView.current?.directory === (destination ?? currentPath)) pendingSelection.current = result;
      const message = action === "compress"
          ? `Created ${result.name}`
          : `Extracted to ${result.name}/`;
      if (!activity.finish(message)) toast.success(message);
      refresh();
    } catch (error) {
      activity.fail(error);
      refresh();
    } finally {
      setBusy("");
    }
  }

  async function purgeTrash() {
    if (!purgeItems?.length || busy) return;
    setBusy("Deleting permanently");
    setPurgeError("");
    try {
      const result: OperationResult = { completed: [], errors: [] };
      for (let index = 0; index < purgeItems.length; index += 500) {
        const batch = await api.deleteTrash(
          purgeItems.slice(index, index + 500).map((item) => item.id),
        );
        result.completed.push(...batch.completed);
        result.errors.push(...batch.errors);
      }
      if (result.completed.length)
        toast.success(
          `${result.completed.length} ${result.completed.length === 1 ? "item" : "items"} permanently deleted`,
        );
      if (result.errors.length) {
        setPurgeError(result.errors.map((item) => item.message).join(" "));
        setPurgeItems(
          purgeItems.filter((item) =>
            result.errors.some((error) => error.path === item.id),
          ),
        );
      } else setPurgeItems(null);
      refresh();
    } catch (error) {
      setPurgeError((error as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function restoreItems(ids: string[]) {
    setBusy("Restoring files");
    const restored: string[] = [];
    const errors: string[] = [];
    try {
      for (const id of ids) {
        try {
          restored.push((await api.restore(id)).path);
        } catch (e) {
          errors.push((e as Error).message);
        }
      }
      if (restored.length)
        toast.success(
          `${restored.length} ${restored.length === 1 ? "item" : "items"} restored`,
        );
      if (errors.length)
        toast.error("Some items could not be restored", {
          description: errors.join(" "),
          duration: 9000,
        });
      refresh();
      usage.rescan(restored);
    } finally {
      setBusy("");
    }
  }
  function beginDeletion(items: DeletionDialog["items"], permanent: boolean) {
    if (busy || deletion || showCollections || !items.length) return;
    const focused = document.activeElement;
    deletionOrigin.current = focused instanceof HTMLElement ? focused : null;
    setDeletion({ items, permanent });
  }
  function deleteUsageItem(item: UsageItem, permanent: boolean) {
    const view = usage.view;
    if (!view?.folder || view.scanning || item.excluded || !item.deletionIdentity) return;
    beginDeletion([{
      path: item.path ?? (view.path === "/" ? "" : view.path) + "/" + item.name,
      name: item.name,
      deletionIdentity: item.deletionIdentity,
    }], permanent);
  }
  async function confirmDeletion() {
    if (!deletion || deletion.errors || busy) return;
    const dialog = deletion;
    const targets: DeletionTarget[] = [];
    const errors: OperationResult["errors"] = [];
    for (const item of dialog.items) {
      if (item.deletionIdentity)
        targets.push({ path: item.path, identity: item.deletionIdentity });
      else
        errors.push({ path: item.path, message: "This item cannot be deleted from Frost." });
    }
    setBusy(dialog.permanent ? "Deleting permanently" : "Moving to Trash");
    try {
      const result = await api.deleteSelection(targets, dialog.permanent);
      const ids = result.trashIds;
      const count = result.completed.length;
      if (count) {
        const withoutUndo = count - (ids?.length ?? 0);
        const verb = dialog.permanent ? "permanently deleted" : "moved to Trash";
        toast.success(`${count} ${count === 1 ? "item" : "items"} ${verb}`, {
          description: !dialog.permanent && withoutUndo > 0
            ? `Open Trash to restore ${withoutUndo === 1 ? "one item" : `${withoutUndo} items`} without an Undo shortcut.` : undefined,
          action: ids?.length ? { label: ids.length === count ? "Undo" : `Undo ${ids.length}`, onClick: () => void restoreItems(ids) } : undefined,
          duration: ids?.length ? 12000 : 4000,
        });
      }
      errors.push(...result.errors);
      setDeletion(errors.length ? { ...dialog, errors } : null);
    } catch (error) {
      for (const { path } of targets)
        errors.push({ path, message: (error as Error).message });
      setDeletion({ ...dialog, errors });
    } finally {
      setBusy("");
      refresh();
      usage.rescan(targets.map(({ path }) => path));
    }
  }
  async function transfer(entries: Pick<FileEntry, "path" | "deletionIdentity">[], destination: string, mode: "copy" | "move", origin: "browser" | "shelf" = "browser") {
    if (transferRequest.current) return;
    const identities = new Map(entries.map((file) => [file.path, file.deletionIdentity]));
    const paths = [...identities.keys()];
    const request = new AbortController();
    transferRequest.current = request;
    const activity = operations.start(mode, paths, destination);
    const cutId = origin === "browser" && mode === "move" && clipboard?.mode === "move" ? clipboard.id : undefined;
    const confirm = (completed: string[], moved: string[]) => {
      if (origin === "shelf" && moved.length) {
        setShelf((current) => {
          const next = new Map(current);
          for (const path of moved) {
            // A reference removed and re-added during the transfer belongs to the new batch.
            if (current.get(path) === shelf.get(path)) next.delete(path);
          }
          return next.size === current.size ? current : next;
        });
      }
      if (!cutId || !completed.length) return;
      const done = new Set(completed);
      setClipboard((old) => {
        if (old?.id !== cutId) return old;
        const remaining = old.files.filter((file) => !done.has(file.path) || identities.get(file.path) !== file.deletionIdentity);
        return remaining.length ? { ...old, files: remaining } : null;
      });
    };
    setBusy(mode === "copy" ? "Copying files" : "Moving files");
    try {
      const result = await api.transfer(paths, destination, mode, activity.onProgress, request.signal, (source, moved) => {
        activity.onCompleted(source);
        if (mode === "move") confirm([source], moved ? [source] : []);
      }, origin === "shelf", paths.map((path) => identities.get(path) ?? ""));
      if (mode === "move") {
        const copies = new Set(result.copiedInPlace);
        confirm(result.completed, result.completed.filter((source) => !copies.has(source)));
      }
      const verb = mode === "copy" ? "copied" : "moved";
      const inPlace = result.copiedInPlace?.length ?? 0;
      const counts = [`${result.completed.length - inPlace} ${verb}`];
      if (inPlace) counts.push(`${inPlace} copied in place`);
      if (result.skipped?.length) counts.push(`${result.skipped.length} skipped`);
      if (result.errors.length) counts.push(`${result.errors.length} failed`);
      const message = counts.join(", ");
      if (!activity.finish(message, result)) toast(message);
    } catch (error) {
      if (!request.signal.aborted) activity.fail(error);
    } finally {
      transferRequest.current = null;
      if (!request.signal.aborted) {
        setBusy("");
        refresh();
      }
    }
  }
  async function pasteFiles() {
    if (!browsingFiles || !clipboard || busy || !listing || listing.readOnly) return;
    await transfer(clipboard.files, currentPath, clipboard.mode);
  }
  async function pasteScreenshot(png: File, destination: string) {
    const view = browserView.current;
    if (view?.directory !== destination) return;
    try {
      const file = await api.saveScreenshot(destination, png);
      if (browserView.current === view)
        pendingSelection.current = { ...file, reveal: true, waitForEntry: true };
      if (browserView.current?.directory === destination) refresh();
      else changes.current?.postMessage("changed");
    } catch (error) {
      if (changes.current) toast.error("Could not save screenshot", { description: (error as Error).message });
    }
  }
  async function submitEdit(event: FormEvent) {
    event.preventDefault();
    if (!editDialog || busy) return;
    const dialog = editDialog;
    if (dialog.type === "move") {
      setEditDialog(null);
      await transfer(dialog.files, dialog.value.trim(), "move");
      return;
    }
    setBusy("Saving changes");
    setDialogError("");
    try {
      if (dialog.type === "folder") {
        const file = await api.mkdir(currentPath, dialog.value.trim());
        toast.success("Folder created");
        pendingSelection.current = file;
      }
      if (dialog.type === "rename") {
        const file = await api.rename(
          dialog.files[0].path,
          dialog.value.trim(),
          dialog.files[0].deletionIdentity,
        );
        toast.success("File renamed");
        pendingSelection.current = file;
      }
      setEditDialog(null);
      refresh();
    } catch (e) {
      setDialogError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  const onSort = (column: SortBy) => {
    if (column === sort)
      setDirection((old) => (old === "asc" ? "desc" : "asc"));
    else {
      setSort(column);
      setDirection(column === "modified" || column === "size" ? "desc" : "asc");
    }
  };
  useEffect(() => {
    const blocked = editDialog || shelfOpen || collectionAction || conversion || editor || deletion ||
      purgeItems || shortcuts || findOpen || changeKey;
    const key = (event: globalThis.KeyboardEvent) => {
      if (blocked || event.defaultPrevented) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.closest('[role="menu"],.operation-details,.transfer-conflict,.media-preview,.miniplayer,[data-edit-file]')) return;
      if (event.code === "Space" && target.closest(".shelf-trigger")) return;
      const input = isEditable(target);
      if (analyzing && !quickLook) {
        if (event.key === "Escape" && !input) returnToFiles();
        if (event.key === "/" && !input) {
          event.preventDefault();
          editPath();
        }
        return;
      }
      if (event.key === "Escape" && !input) {
        if (quickLook) {
          setQuickLook(null);
          return;
        }
        if (showCollections) return;
        setSelected(new Set());
        setQuery("");
        return;
      }
      if (input) return;
      if (quickLook) {
        if (event.code === "Space") {
          event.preventDefault();
          if (!event.repeat) setQuickLook(null);
          return;
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          const index = quickViewFiles.findIndex((f) => f.path === quickLook.path);
          const next = quickViewFiles[index + (event.key === "ArrowLeft" ? -1 : 1)];
          if (index >= 0 && next) {
            setFindLine(null);
            setQuickLook(next);
          }
        }
        return;
      }
      if (showCollections) return;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key.toLowerCase() === "k" && !showTrash) {
        event.preventDefault();
        setFindOpen(true);
        return;
      }
      if (mod && event.shiftKey && event.code === "Period") {
        event.preventDefault();
        changeHidden(!listHidden);
        return;
      }
      if (mod && event.key.toLowerCase() === "a") {
        event.preventDefault();
        setSelected(new Set(visible.map((f) => f.path)));
      }
      if (mod && event.key.toLowerCase() === "c" && selected.size) {
        event.preventDefault();
        handleAction("copy");
      }
      if (mod && event.key.toLowerCase() === "x" && selected.size) {
        event.preventDefault();
        handleAction("cut");
      }
      if (event.code === "Space" && focusedFile) {
        event.preventDefault();
        if (!event.repeat) open(focusedFile);
      }
      if (event.key === "F2" && focusedFile) {
        event.preventDefault();
        beginEdit("rename");
      }
      if (
        event.key === "Delete" && !showTrash && selectedFiles.length && !busy &&
        !event.repeat && !mod && !event.altKey &&
        !document.querySelector('[role="menu"],[role="dialog"],[role="alertdialog"]')
      ) {
        event.preventDefault();
        if (event.shiftKey) {
          if (!listing?.readOnly) beginDeletion(selectedFiles, true);
        } else handleAction("trash");
      }
      if (event.key === "/") {
        event.preventDefault();
        setEditingPath(true);
        requestAnimationFrame(() => {
          pathRef.current?.focus();
          pathRef.current?.select();
        });
      }
      if (event.key === "f" && !mod) {
        event.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchRef.current?.focus());
      }
    };
    const pasteFromClipboard = (event: ClipboardEvent) => {
      if (blocked || quickLook || !browsingFiles || !listing || listing.readOnly || event.defaultPrevented)
        return;
      const { target, clipboardData } = event;
      if (!clipboardData || isEditable(target) || isEditable(document.activeElement) ||
          document.querySelector('[role="menu"],[role="dialog"],[role="alertdialog"]'))
        return;
      if (target instanceof Element && target.closest(".operation-details,.transfer-conflict,.media-preview,.miniplayer")) return;

      const item = Array.from(clipboardData.items).find(({ kind, type }) => kind === "file" && type === "image/png");
      const png = item?.getAsFile() ?? Array.from(clipboardData.files).find(({ type }) => type === "image/png");
      if (item || png || clipboardData.types.includes("image/png")) {
        event.preventDefault();
        if (png) void pasteScreenshot(png, listing.path);
        else toast.error("Frost could not read the clipboard PNG.");
        return;
      }
      if (clipboard && !busy) {
        event.preventDefault();
        void pasteFiles();
      }
    };
    window.addEventListener("keydown", key);
    window.addEventListener("paste", pasteFromClipboard);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("paste", pasteFromClipboard);
    };
  });

  if (bootError)
    return (
      <div className="startup-screen">
        <Snowflake size={36} />
        <h1>Frost could not connect</h1>
        <p>{bootError}</p>
        <Button variant="outline" onClick={() => window.location.reload()}>
          Try again
        </Button>
      </div>
    );
  if (!session)
    return (
      <div className="startup-screen">
        <Snowflake size={36} />
        <span className="startup-name">Frost</span>
        <LoaderCircle size={18} className="spin" />
      </div>
    );

  const title = showCollections ? "Collections" : showTrash
    ? "Trash"
    : toolbarPath === session.home
      ? "Home"
      : toolbarPath.split("/").filter(Boolean).pop() || "Files";
  const editPath = () => {
    setPathInput(toolbarPath);
    setShowTrash(false);
    setEditingPath(true);
    requestAnimationFrame(() => {
      pathRef.current?.focus();
      pathRef.current?.select();
    });
  };
  function openCrumb(destination: string) {
    const scan = usage.view;
    if (!map && scan && withinFolder(scan.root, destination))
      usage.show(destination);
    else go(destination);
  }
  const modalTitle =
    editDialog?.type === "folder"
      ? "New folder"
      : editDialog?.type === "rename"
        ? "Rename item"
        : "Move to a folder";
  const collectionCount = collections.details?.data?.count ?? collections.current?.count;
  let collectionStatus = "";
  if (collections.savedFilter) {
    const finished = collections.details && !collections.details.loading && !collections.details.error;
    const matches = collectionCount ?? (finished ? 0 : undefined);
    if (matches !== undefined) collectionStatus = `${matches} ${matches === 1 ? "match" : "matches"}`;
  } else if (collectionCount !== undefined) {
    collectionStatus = collections.labelFilter && collectionReferences
      ? `${collectionReferences.length} of ${collectionCount} references`
      : `${collectionCount} ${collectionCount === 1 ? "reference" : "references"}`;
  }

  return (
    <TooltipProvider delayDuration={350}>
      <div className={cn("app-shell", sidebar && "with-sidebar")}>
        {sidebar && (
          <aside className="sidebar" aria-label="Folder navigation">
            <div className="sidebar-brand">
              <span className="frost-brand">
                <Snowflake size={19} />
                Frost
              </span>
              <Tip label="Hide sidebar">
                <Button
                  size="icon"
                  aria-label="Hide sidebar"
                  onClick={() => setSidebar(false)}
                >
                  <PanelLeft />
                </Button>
              </Tip>
            </div>
            <div className="sidebar-group">
              <span className="section-label">Favorites</span>
              {session.places.map((place) => {
                const Icon = placeIcons[place.name] || Folder;
                return (
                  <button
                    key={place.path}
                    className={cn(
                      "nav-item",
                      !showTrash && !showCollections && toolbarPath === place.path && "active",
                    )}
                    aria-current={
                      !showTrash && !showCollections && toolbarPath === place.path
                        ? "page"
                        : undefined
                    }
                    onClick={() => go(place.path)}
                  >
                    <Icon size={15} />
                    <span>{place.name}</span>
                  </button>
                );
              })}
            </div>
            {pins.length > 0 && (
              <div className="sidebar-group">
                <span className="section-label">Pinned</span>
                {pins.map((pin) => (
                  <button
                    key={pin.path}
                    className={cn(
                      "nav-item",
                      !showTrash && !showCollections && toolbarPath === pin.path && "active",
                    )}
                    onClick={() => go(pin.path)}
                    title={pin.path}
                  >
                    <Folder size={15} />
                    <span>{pin.name}</span>
                  </button>
                ))}
              </div>
            )}
            {(devices.length > 0 || deviceError) && (
              <div className="sidebar-group">
                <span className="section-label">Devices</span>
                {devices.map((device) => (
                  <div className="device-row" key={device.id}>
                  <button
                    className={cn(
                      "nav-item",
                      !showTrash && !showCollections && device.path === toolbarPath && "active",
                    )}
                    disabled={!device.path}
                    title={
                      device.path
                        ? `${device.path}${device.readOnly ? " · Read-only" : ""}`
                        : "Not mounted. Open it in your system file manager to mount it."
                    }
                    onClick={() => device.path && go(device.path)}
                  >
                    <HardDrive size={15} />
                    <span>{device.name}</span>
                    {device.readOnly && <LockKeyhole size={11} />}
                  </button>
                  {device.path && browsingFiles && <Tip label="Show space usage">
                    <Button size="icon" aria-label={`Analyze ${device.name}`} onClick={() => openSpaceUsage(device.path!)}>
                      <ChartPie size={14}/>
                    </Button>
                  </Tip>}
                  </div>
                ))}
                {deviceError && (
                  <span className="device-note">Devices unavailable</span>
                )}
              </div>
            )}
            <div className="sidebar-bottom">
              <button
                className={cn("nav-item", showCollections && "active")}
                aria-current={showCollections ? "page" : undefined}
                onClick={openCollections}
              >
                <Bookmark size={15} />
                <span>Collections</span>
              </button>
              <button
                className={cn("nav-item", showTrash && "active")}
                onClick={showTrashFolder}
              >
                <Trash2 size={15} />
                <span>Trash</span>
              </button>
            </div>
          </aside>
        )}
        <main className="main-shell">
          <header className={cn("topbar", searchOpen && "search-expanded")}>
            {!sidebar && (
              <div className="collapsed-brand">
                <span className="frost-brand">
                  <Snowflake size={18} />
                  Frost
                </span>
                <Tip label="Show sidebar">
                  <Button
                    size="icon"
                    aria-label="Show sidebar"
                    onClick={() => setSidebar(true)}
                  >
                    <PanelLeft />
                  </Button>
                </Tip>
              </div>
            )}
            <div className="navigation-buttons">
              <Tip label="Back">
                <Button
                  size="icon"
                  aria-label="Back"
                  disabled={navIndex <= 0 && !showTrash && !analyzing && !showCollections}
                  onClick={() =>
                    showCollections ? closeCollections() : analyzing ? returnToFiles() : showTrash ? setShowTrash(false) : window.history.back()
                  }
                >
                  <ChevronLeft />
                </Button>
              </Tip>
              <Tip label="Forward">
                <Button
                  size="icon"
                  aria-label="Forward"
                  disabled={navIndex >= navLength - 1 || !browsingFiles}
                  onClick={() => window.history.forward()}
                >
                  <ChevronRight />
                </Button>
              </Tip>
              <Tip label="Parent folder">
                <Button
                  size="icon"
                  aria-label="Parent folder"
                  disabled={!!map || (usage.view ? usage.view.path === usage.view.root : !listing?.parent || !browsingFiles)}
                  onClick={() => usage.view
                    ? usage.show(usage.view.path.slice(0, usage.view.path.lastIndexOf("/")) || "/")
                    : listing?.parent && go(listing.parent)}
                >
                  <ArrowUp />
                </Button>
              </Tip>
            </div>
            {editingPath ? (
              <form
                className="path-editor"
                onSubmit={(event) => {
                  event.preventDefault();
                  go(pathInput);
                }}
              >
                <input
                  ref={pathRef}
                  aria-label="Folder path"
                  value={pathInput}
                  placeholder="Enter a folder path"
                  spellCheck={false}
                  autoComplete="off"
                  list="folder-suggestions"
                  onChange={(event) => setPathInput(event.target.value)}
                  onFocus={(event) => event.target.select()}
                  onBlur={() => setEditingPath(false)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.stopPropagation();
                      setEditingPath(false);
                      setPathInput(toolbarPath);
                    }
                  }}
                />
                <datalist id="folder-suggestions">
                  {[
                    ...session.places,
                    ...pins,
                    ...(listing?.entries.filter(
                      (file) => file.kind === "folder",
                    ) || []),
                  ].map((place, i) => (
                    <option
                      key={`${place.path}-${i}`}
                      value={shortenPath(place.path, session.home)}
                    />
                  ))}
                </datalist>
                <Button
                  size="icon"
                  type="submit"
                  aria-label="Open path"
                  onMouseDown={(event) => event.preventDefault()}
                >
                  <ArrowRight />
                </Button>
              </form>
            ) : (
              <nav
                ref={crumbsRef}
                className="path-breadcrumbs"
                aria-label={showCollections ? "Current view" : "Folder path"}
                onClick={(event) => {
                  if (!showCollections && event.target === event.currentTarget) editPath();
                }}
              >
                {showCollections ? (
                  <span>Collections</span>
                ) : showTrash ? (
                  <span>Trash</span>
                ) : (
                  (() => {
                    const scan = usage.view;
                    const inHome = withinFolder(session.home, toolbarPath) &&
                      (!scan || (withinFolder(session.home, scan.root) && withinFolder(session.root, session.home)));
                    const base = inHome ? session.home : scan ? session.root : "/";
                    const parts = (base === "/" ? toolbarPath : toolbarPath.slice(base.length))
                      .split("/")
                      .filter(Boolean);
                    const crumbs = [
                      { label: inHome ? "Home" : base.split("/").pop() || "Filesystem", path: base },
                      ...parts.map((label, index) => ({
                        label,
                        path:
                          (base === "/" ? "" : base) +
                          "/" +
                          parts.slice(0, index + 1).join("/"),
                      })),
                    ];
                    return crumbs.map((crumb, index) => (
                      <span className="path-crumb" key={crumb.path}>
                        {index > 0 && (
                          <ChevronRight size={12} aria-hidden="true" />
                        )}
                        <button
                          aria-current={
                            index === crumbs.length - 1 ? "page" : undefined
                          }
                          title={
                            index === crumbs.length - 1
                              ? `Edit path: ${toolbarPath}`
                              : crumb.path
                          }
                          onClick={() =>
                            index === crumbs.length - 1
                              ? editPath()
                              : openCrumb(crumb.path)
                          }
                        >
                          {crumb.label}
                        </button>
                      </span>
                    ));
                  })()
                )}
              </nav>
            )}
            <div className="toolbar-actions">
              {browsingFiles && (
                <>
                  {selectedFiles.some((file) => file.kind !== "folder") && (
                    <Tip label="Add to collection">
                      <Button size="icon" aria-label="Add selected files to collection" onClick={() => handleAction("add-to-collection")}>
                        <BookmarkPlus />
                      </Button>
                    </Tip>
                  )}
                  <Tip label="Find files or contents (Ctrl K)">
                    <Button
                      size="sm"
                      className="find-button"
                      aria-label="Find files or contents"
                      onClick={() => setFindOpen(true)}
                    >
                      <Search size={14} />
                      <span>Find files</span>
                      <kbd>Ctrl K</kbd>
                    </Button>
                  </Tip>
                  <ViewOptions
                    view={view}
                    onViewChange={setView}
                    onMap={() => openMap(currentPath, focusedFile ?? undefined)}
                    sort={sort}
                    onSort={onSort}
                    direction={direction}
                    onDirectionChange={setDirection}
                    showKind={showKind}
                    onShowKindChange={setShowKind}
                  />
                </>
              )}
              <Dropdown.Root
                onOpenChange={(open) => {
                  if (open) setActionsPage("main");
                }}
              >
                <Dropdown.Trigger asChild>
                  <Button size="icon" aria-label="Actions">
                    <Ellipsis />
                  </Button>
                </Dropdown.Trigger>
                <Dropdown.Portal>
                  <Dropdown.Content
                    className="menu"
                    align="end"
                    sideOffset={6}
                    onCloseAutoFocus={(event) => {
                      if (editingPath) event.preventDefault();
                    }}
                  >
                    {actionsPage === "main" ? (
                      <>
                        {browsingFiles && (
                          <>
                            <Dropdown.Item
                              className="menu-item"
                              disabled={!!busy || !listing || listing.readOnly}
                              onSelect={() => beginEdit("folder")}
                            >
                              <FolderPlus size={15} />
                              <span>New folder</span>
                            </Dropdown.Item>
                            <Dropdown.Item
                              className="menu-item"
                              disabled={
                                !!busy ||
                                !clipboard ||
                                !listing ||
                                listing.readOnly
                              }
                              onSelect={() => void pasteFiles()}
                            >
                              <Clipboard size={15} />
                              <span>
                                Paste Frost files{clipboard ? ` (${clipboard.files.length})` : ""}
                              </span>
                            </Dropdown.Item>
                            {selectedFiles.length > 0 && (
                              <Dropdown.Item
                                className="menu-item"
                                onSelect={(event) => {
                                  event.preventDefault();
                                  setActionsPage("selection");
                                }}
                              >
                                <Info size={15} />
                                <span>
                                  {selectedFiles.length === 1
                                    ? "Selected item"
                                    : "Selected items"}
                                </span>
                                <ChevronRight size={14} />
                              </Dropdown.Item>
                            )}
                            <Dropdown.Separator className="menu-separator" />
                            <Dropdown.Item
                              className="menu-item"
                              disabled={!listing}
                              onSelect={togglePin}
                            >
                              <Star size={15} />
                              <span>
                                {pinned ? "Unpin folder" : "Pin folder"}
                              </span>
                            </Dropdown.Item>
                            <Dropdown.Item
                              className="menu-item"
                              disabled={!listing?.parent}
                              onSelect={() =>
                                listing?.parent && go(listing.parent)
                              }
                            >
                              <ArrowUp size={15} />
                              <span>Parent folder</span>
                            </Dropdown.Item>
                            <Dropdown.Item
                              className="menu-item"
                              onSelect={editPath}
                            >
                              <FolderOpen size={15} />
                              <span>Go to folder</span>
                              <span className="menu-key">/</span>
                            </Dropdown.Item>
                          </>
                        )}
                        {browsingFiles && <Dropdown.Item className="menu-item" disabled={!listing}
                          onSelect={() => openSpaceUsage(currentPath)}><HardDrive size={15}/>Show space usage</Dropdown.Item>}
                        <Dropdown.Item
                          className="menu-item"
                          disabled={showCollections ? collections.catalog.loading : !!map || (usage.view ? usage.view.scanning : loading || !!busy)}
                          onSelect={showCollections ? collections.refresh : usage.view ? usage.refresh : refresh}
                        >
                          <RefreshCw size={15} />
                          <span>Refresh</span>
                        </Dropdown.Item>
                        <Dropdown.Separator className="menu-separator" />
                        <Dropdown.CheckboxItem
                          className="menu-item"
                          disabled={analyzing || showCollections}
                          checked={listHidden}
                          onCheckedChange={changeHidden}
                        >
                          <Eye size={15} />
                          <span>Show hidden files</span>
                          <Dropdown.ItemIndicator>
                            <Check size={14} />
                          </Dropdown.ItemIndicator>
                        </Dropdown.CheckboxItem>
                        <Dropdown.CheckboxItem
                          className="menu-item"
                          checked={sidebar}
                          onCheckedChange={setSidebar}
                        >
                          <PanelLeft size={15} />
                          <span>Show sidebar</span>
                          <Dropdown.ItemIndicator>
                            <Check size={14} />
                          </Dropdown.ItemIndicator>
                        </Dropdown.CheckboxItem>
                        <Dropdown.Item
                          className="menu-item"
                          onSelect={(event) => {
                            event.preventDefault();
                            setActionsPage("appearance");
                          }}
                        >
                          <Sun size={15} />
                          <span>Appearance</span>
                          <ChevronRight size={14} />
                        </Dropdown.Item>
                        <Dropdown.Item
                          className="menu-item"
                          onSelect={openCollections}
                        >
                          <Bookmark size={15} />
                          <span>Collections</span>
                        </Dropdown.Item>
                        <Dropdown.Item
                          className="menu-item"
                          onSelect={showTrashFolder}
                        >
                          <Trash2 size={15} />
                          <span>Trash</span>
                        </Dropdown.Item>
                        <Dropdown.Item
                          className="menu-item"
                          onSelect={() => setChangeKey(true)}
                        >
                          <LockKeyhole size={15} />
                          <span>Change access key</span>
                        </Dropdown.Item>
                        <Dropdown.Item
                          className="menu-item"
                          onSelect={() => void onLock()}
                        >
                          <LockKeyhole size={15} />
                          <span>Lock Frost</span>
                        </Dropdown.Item>
                        <Dropdown.Item
                          className="menu-item"
                          onSelect={(event) => {
                            event.preventDefault();
                            setActionsPage("lock");
                          }}
                        >
                          <LockKeyhole size={15} />
                          <span>Automatic lock</span>
                          <ChevronRight size={14} />
                        </Dropdown.Item>
                        <Dropdown.Item
                          className="menu-item"
                          onSelect={() => setShortcuts(true)}
                        >
                          <Keyboard size={15} />
                          <span>Keyboard shortcuts</span>
                        </Dropdown.Item>
                      </>
                    ) : (
                      <>
                        <Dropdown.Item
                          className="menu-item"
                          onSelect={(event) => {
                            event.preventDefault();
                            setActionsPage("main");
                          }}
                        >
                          <ChevronLeft size={15} />
                          <span>Back</span>
                        </Dropdown.Item>
                        <Dropdown.Separator className="menu-separator" />
                        <Dropdown.Label className="menu-label">
                          {actionsPage === "appearance"
                            ? "Appearance"
                            : actionsPage === "lock"
                              ? "Lock after inactivity"
                              : "Selected items"}
                        </Dropdown.Label>
                        {actionsPage === "selection" && browsingFiles ? (
                          fileActionsFor(selectedFiles, listing?.entries).map(({ id, label, icon: Icon, shortcut, divider }) =>
                            id === "open-with" ? (
                              <OpenWithSubmenu
                                key={id}
                                file={selectedFiles[0]}
                                kind="dropdown"
                                disabled={
                                  fileActionDisabled(id, selectedFiles, listing?.readOnly, !!busy)
                                }
                              />
                            ) : (
                              <Dropdown.Item
                                key={id}
                                className={cn(
                                  "menu-item",
                                  divider && "menu-group-start",
                                  id === "trash" && "menu-danger",
                                )}
                                disabled={
                                  fileActionDisabled(id, selectedFiles, listing?.readOnly, !!busy)
                                }
                                onSelect={() => handleAction(id)}
                              >
                                <Icon size={15} />
                                <span>
                                  {id === "pin" &&
                                  pins.some(
                                    (pin) =>
                                      pin.path === selectedFiles[0]?.path,
                                  )
                                    ? "Unpin folder"
                                    : label}
                                </span>
                                {shortcut && (
                                  <span className="menu-key">{shortcut}</span>
                                )}
                              </Dropdown.Item>
                            ),
                          )
                        ) : actionsPage === "lock" ? (
                          <Dropdown.RadioGroup
                            value={String(idleMinutes)}
                            onValueChange={(value) =>
                              void onIdleChange(Number(value))
                            }
                          >
                            {[0, 5, 15, 30, 60].map((minutes) => (
                              <Dropdown.RadioItem
                                value={String(minutes)}
                                key={minutes}
                                className="menu-item"
                              >
                                <span>
                                  {minutes ? `${minutes} minutes` : "Never"}
                                </span>
                                <Dropdown.ItemIndicator>
                                  <Check size={14} />
                                </Dropdown.ItemIndicator>
                              </Dropdown.RadioItem>
                            ))}
                          </Dropdown.RadioGroup>
                        ) : (
                          <Dropdown.RadioGroup
                            value={theme}
                            onValueChange={(value) =>
                              setTheme(value as typeof theme)
                            }
                          >
                            {(["system", "light", "dark"] as const).map(
                              (option) => (
                                <Dropdown.RadioItem
                                  key={option}
                                  value={option}
                                  className="menu-item"
                                >
                                  {option === "system" ? (
                                    <Monitor size={15} />
                                  ) : option === "light" ? (
                                    <Sun size={15} />
                                  ) : (
                                    <Moon size={15} />
                                  )}
                                  <span>
                                    {option[0].toUpperCase() + option.slice(1)}
                                  </span>
                                  <Dropdown.ItemIndicator>
                                    <Check size={14} />
                                  </Dropdown.ItemIndicator>
                                </Dropdown.RadioItem>
                              ),
                            )}
                          </Dropdown.RadioGroup>
                        )}
                      </>
                    )}
                  </Dropdown.Content>
                </Dropdown.Portal>
              </Dropdown.Root>
              {browsingFiles && (
                <>
                  <Tip label={preview ? "Hide inspector" : "Show inspector"}>
                    <Button
                      size="icon"
                      aria-label={preview ? "Hide inspector" : "Show inspector"}
                      aria-pressed={preview}
                      onClick={() => setPreview(!preview)}
                    >
                      <Info />
                    </Button>
                  </Tip>
                  {searchOpen || query ? (
                    <div className="search-input">
                      <ListFilter size={14} />
                      <input
                        autoFocus
                        ref={searchRef}
                        aria-label="Filter this folder"
                        placeholder="Filter this folder"
                        value={query}
                        onChange={(event) => {
                          setQuery(event.target.value);
                          setSelected(new Set());
                        }}
                        onBlur={() => {
                          if (!query) setSearchOpen(false);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") {
                            event.stopPropagation();
                            setQuery("");
                            setSearchOpen(false);
                          }
                        }}
                      />
                      <button
                        aria-label="Close search"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          setQuery("");
                          setSearchOpen(false);
                        }}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ) : (
                    <Tip label="Filter this folder">
                      <Button
                        size="icon"
                        aria-label="Filter this folder"
                        onClick={() => {
                          setSearchOpen(true);
                          requestAnimationFrame(() =>
                            searchRef.current?.focus(),
                          );
                        }}
                      >
                        <ListFilter />
                      </Button>
                    </Tip>
                  )}
                </>
              )}
            </div>
          </header>
          <div className="workspace">
            {map && (
              <FolderMap key={map.root} location={map} hidden={listHidden}
                analyze={openSpaceUsage} openFolder={go} close={returnToFiles} preview={setQuickLook}
                resume={usage.view ? () => {
                  window.history.replaceState({frostIndex: navIndex, frostUsage: usage.view!.root}, "");
                  setMap(null);
                } : undefined}
                reveal={item => revealItem(item.path, item.name, item.deletionIdentity)}
                copyPath={copyPath}/>
            )}
            {usage.view && (
              <div className={map ? "suspended-scan" : "active-scan"}>
              <SpaceUsagePane
                view={usage.view}
                show={usage.show}
                close={returnToFiles}
                refresh={usage.refresh}
                reveal={item => revealItem(item.path, item.name, item.deletionIdentity)}
                preview={setQuickLook}
                copyPath={copyPath}
                map={item => openMap(usage.view!.root, item ?? (usage.view!.path !== usage.view!.root
                  ? {path:usage.view!.path} : undefined))}
                busy={!!busy}
                deleteItem={deleteUsageItem}
              />
              </div>
            )}
            {showCollections ? (
              <CollectionsPane
                catalog={collections.catalog}
                current={collections.current}
                savedFilter={collections.savedFilter}
                folderChoices={[
                  ...session.places,
                  ...pins,
                  { name: "Filesystem", path: session.root },
                  ...(listing ? [{ name: "Current folder", path: listing.path }] : []),
                ]}
                saved={collections.saved}
                deletedFilter={collections.deletedFilter}
                details={collections.details}
                references={collectionReferences}
                labelFilter={collections.labelFilter}
                labelOptions={collections.labelOptions}
                setLabelFilter={collections.setLabelFilter}
                labelsChanged={collections.labelsChanged}
                select={collections.select}
                refresh={collections.refresh}
                create={() => setCollectionAction({ type: "create" })}
                deleteCollection={(collection) => setCollectionAction({ type: "delete", collection })}
                removed={collections.removed}
                preview={(file) => { setFindLine(null); setQuickLook(file); }}
                reveal={revealItem}
              />
            ) : showTrash ? (
              <section className="trash-view">
                <div className="trash-heading">
                  <p className="trash-intro">
                    System Trash
                    {trash.some((item) => item.source === "legacy")
                      ? " · Includes earlier Frost Trash items"
                      : ""}
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      !trash.length || !!busy || trashLoading || !!trashError
                    }
                    onClick={() => {
                      setPurgeError("");
                      setPurgeItems([...trash]);
                    }}
                  >
                    <Trash2 size={14} />
                    Empty Trash
                  </Button>
                </div>
                {trashError ? (
                  <div className="error-state">
                    <CircleAlert size={30} />
                    <h2>Trash could not be loaded</h2>
                    <p>{trashError}</p>
                    <Button variant="outline" onClick={() => void loadTrash()}>
                      Try again
                    </Button>
                  </div>
                ) : trashLoading ? (
                  <div className="preview-loading">
                    <LoaderCircle className="spin" />
                    Loading Trash
                  </div>
                ) : !trash.length ? (
                  <div className="empty-state">
                    <Trash2 size={36} strokeWidth={1.25} />
                    <h2>Nothing in Trash</h2>
                    <p>Files you remove in Frost will appear here.</p>
                  </div>
                ) : (
                  <div className="trash-list">
                    {trash.map((item) => (
                      <div className="trash-row" key={item.id}>
                        <div className="trash-file-icon">
                          <FileText size={22} />
                        </div>
                        <div>
                          <strong>{item.name}</strong>
                          <span title={item.originalPath}>
                            {item.originalPath}
                          </span>
                        </div>
                        <time>{formatDate(item.trashedAt)}</time>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!!busy}
                          onClick={() => void restoreItems([item.id])}
                        >
                          <Undo2 size={14} />
                          Restore
                        </Button>
                        <Tip label="Delete permanently">
                          <Button
                            size="icon"
                            aria-label={`Delete ${item.name} permanently`}
                            disabled={!!busy}
                            onClick={() => {
                              setPurgeError("");
                              setPurgeItems([item]);
                            }}
                          >
                            <Trash2 size={15} />
                          </Button>
                        </Tip>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            ) : (
              <div className={cn("browse-pane", analyzing && "browse-away")} inert={analyzing}>
                {error ? (
                  <div className="error-state">
                    <CircleAlert size={34} strokeWidth={1.25} />
                    <h2>This folder could not be opened</h2>
                    <p>{error}</p>
                    <code>{path}</code>
                    <div>
                      <Button variant="outline" onClick={refresh}>
                        <RefreshCw size={15} />
                        Try again
                      </Button>
                      <Button
                        variant="outline"
                        onClick={() => go(session.root)}
                      >
                        <House size={15} />
                        Go home
                      </Button>
                    </div>
                  </div>
                ) : (
                  <FileBrowser
                    key={listing?.path || path}
                    files={visible}
                    directoryEntries={listing?.entries || []}
                    view={view}
                    showThumbnails={browsingFiles}
                    showKind={showKind}
                    selected={selected}
                    cutPaths={cutPaths}
                    busy={!!busy}
                    loading={loading}
                    query={query}
                    sort={sort}
                    direction={direction}
                    onSort={onSort}
                    onSelect={select}
                    onOpen={open}
                    onAction={handleAction}
                    onNew={() => beginEdit("folder")}
                    onClearFilter={() => setQuery("")}
                    onClearSelection={() => setSelected(new Set())}
                    onSelectMany={setSelected}
                    currentPath={currentPath}
                    isPinned={(folderPath) =>
                      pins.some((pin) => pin.path === folderPath)
                    }
                    onPinCurrent={togglePin}
                    onSpaceUsage={() => openSpaceUsage(currentPath)}
                    revealPath={revealPath}
                    onRevealed={onRevealed}
                    readOnly={listing?.readOnly ?? true}
                    onPasteFiles={() => void pasteFiles()}
                    canPaste={!!clipboard}
                    hidden={listHidden}
                    onToggleHidden={() => changeHidden(!listHidden)}
                    onViewChange={setView}
                    onTogglePreview={() => setPreview(!preview)}
                    previewOpen={preview}
                  />
                )}
                {preview && (
                  <aside
                    className="preview-aside"
                    style={{ width: previewWidth }}
                  >
                    <div
                      className="resize-handle"
                      role="separator"
                      aria-label="Resize preview"
                      aria-orientation="vertical"
                      aria-valuemin={240}
                      aria-valuemax={520}
                      aria-valuenow={previewWidth}
                      tabIndex={0}
                      onKeyDown={(event) => {
                        if (event.key === "ArrowLeft")
                          setPreviewWidth((w) => Math.min(520, w + 20));
                        if (event.key === "ArrowRight")
                          setPreviewWidth((w) => Math.max(240, w - 20));
                      }}
                      onPointerDown={(event) => {
                        const startX = event.clientX,
                          startWidth = previewWidth;
                        event.currentTarget.setPointerCapture(event.pointerId);
                        const node = event.currentTarget;
                        const move = (e: PointerEvent) =>
                          setPreviewWidth(
                            Math.max(
                              240,
                              Math.min(520, startWidth + startX - e.clientX),
                            ),
                          );
                        const end = () => {
                          node.removeEventListener("pointermove", move);
                          node.removeEventListener("pointerup", end);
                          node.removeEventListener("pointercancel", end);
                        };
                        node.addEventListener("pointermove", move);
                        node.addEventListener("pointerup", end);
                        node.addEventListener("pointercancel", end);
                      }}
                    />
                    <Preview
                      file={focusedFile}
                      selectionCount={selected.size}
                      folder={
                        listing
                          ? {
                              name: title,
                              path: shortenPath(currentPath, session.home),
                              count: listing.entries.length,
                            }
                          : undefined
                      }
                      onClose={() => setPreview(false)}
                      onExpand={() => focusedFile && setQuickLook(focusedFile)}
                      onOpen={go}
                      onCopyPath={copyPath}
                    />
                    <OperationActivity operations={operations} theme={effectiveTheme} home={session.home} />
                  </aside>
                )}
              </div>
            )}
          </div>
          <div className="workspace-dock">
            <Miniplayer />
            {(!preview || !browsingFiles) && (
              <OperationActivity operations={operations} floating theme={effectiveTheme} home={session.home} />
            )}
          </div>
          <footer className="statusbar">
            <span className="status-folder" title={showCollections ? undefined : toolbarPath}>
              {title}
              {browsingFiles && listing?.readOnly && (
                <span className="readonly-label">
                  <LockKeyhole size={10} />
                  Read-only
                </span>
              )}
              {browsingFiles && (refreshError || folderRefresh.notice) && (
                <Tip label={refreshError
                  ? `${refreshError} The last listing is still shown. Use Refresh to try again.`
                  : folderRefresh.notice}>
                  <span className="refresh-warning" tabIndex={0}>Refresh unavailable</span>
                </Tip>
              )}
            </span>
            <OperationStatus operations={operations} inspector={preview && browsingFiles} />
            <FileShelf
              entries={shelf}
              open={shelfOpen}
              setOpen={setShelfOpen}
              destination={shelfDestination}
              busy={!!busy}
              transferTooLarge={transferTooLarge}
              zipTooLarge={zipTooLarge}
              canAdd={selectedFiles.some((file) => file.kind !== "folder")}
              add={() => handleAction("add-to-shelf")}
              remove={(path) => setShelf((current) => {
                const next = new Map(current);
                next.delete(path);
                return next;
              })}
              clear={() => setShelf(new Map())}
              runHere={(action) => {
                if (!shelfDestination || busy || !shelf.size || (action === "zip" ? zipTooLarge : transferTooLarge)) return;
                const paths = [...shelf.keys()];
                setShelfOpen(false);
                if (action === "zip") void archive("compress", paths, shelfDestination);
                else void transfer([...shelf.values()], shelfDestination, action, "shelf");
              }}
              save={() => {
                setShelfOpen(false);
                setCollectionAction({ type: "save-shelf", paths: [...shelf.keys()] });
              }}
            />
            <span className="status-count" aria-live="polite">
              {map ? "Folder map" : usage.view ? <UsageStatus view={usage.view} /> : busy && !["Copying files", "Moving files", "Creating ZIP", "Extracting archive"].includes(busy) ? (
                <>
                  <LoaderCircle size={11} className="spin" />
                  {busy}…
                </>
              ) : showTrash ? (
                `${trash.length} items`
              ) : showCollections ? (
                collectionStatus
              ) : selected.size ? (
                `${selected.size} of ${visible.length.toLocaleString()} selected`
              ) : (
                `${visible.length.toLocaleString()} ${visible.length === 1 ? "item" : "items"}${query ? ` of ${listing?.entries.length || 0}` : ""}`
              )}
            </span>
          </footer>
        </main>
      </div>
      <OperationDetails operations={operations} />
      <TransferConflictDialog operations={operations} />
      {conversion && <ConversionDialog {...conversion} refresh={refresh} close={() => setConversion(null)} />}
      {editor && <FileEditor key={editor.path} file={editor} draftMemory={draftMemory} refresh={refresh} close={() => {
        draftMemory.current = null;
        setEditor(null);
        if (browsingFiles) setQuickLook(editor);
      }} />}
      {collectionAction && (
        <CollectionDialog
          action={collectionAction}
          catalog={collections.catalog}
          refresh={collections.refresh}
          close={() => {
            setCollectionAction(null);
            if (collectionAction.type === "save-shelf") setShelfOpen(true);
          }}
          created={collections.created}
          deleted={collections.deleted}
          added={(id) => { collections.select(id); collections.refresh(); }}
        />
      )}
      <Dialog
        open={!!editDialog}
        onOpenChange={(value) => {
          if (!value && !busy) setEditDialog(null);
        }}
      >
        <DialogContent
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          <DialogTitle>{modalTitle}</DialogTitle>
          <DialogDescription>
            {editDialog?.type === "move"
              ? "Enter the destination folder. Existing items are never replaced by this operation."
              : editDialog?.type === "rename"
                ? "Choose a new name, including the file extension."
                : `Create a folder inside ${shortenPath(currentPath, session.home)}.`}
          </DialogDescription>
          <form onSubmit={submitEdit}>
            <label className="dialog-field">
              {editDialog?.type === "move" ? "Destination path" : "Name"}
              <input
                autoFocus
                required
                spellCheck={false}
                value={editDialog?.value || ""}
                disabled={!!busy}
                placeholder={
                  editDialog?.type === "move"
                    ? "~/Documents"
                    : "Untitled folder"
                }
                onFocus={(event) => {
                  if (editDialog?.type === "rename") {
                    const dot = event.currentTarget.value.lastIndexOf(".");
                    event.currentTarget.setSelectionRange(
                      0,
                      dot > 0 ? dot : event.currentTarget.value.length,
                    );
                  }
                }}
                onChange={(event) =>
                  setEditDialog((old) =>
                    old ? { ...old, value: event.target.value } : null,
                  )
                }
              />
            </label>
            {dialogError && (
              <p role="alert" className="form-error">
                {dialogError}
              </p>
            )}
            <div className="dialog-actions">
              <Button
                type="button"
                variant="outline"
                disabled={!!busy}
                onClick={() => setEditDialog(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="default"
                disabled={!!busy}
              >
                {busy && <LoaderCircle size={15} className="spin" />}
                {editDialog?.type === "folder"
                  ? "Create folder"
                  : editDialog?.type === "rename"
                    ? "Save name"
                    : "Move items"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!deletion}
        onOpenChange={(open) => {
          if (!open && !busy) setDeletion(null);
        }}
      >
        {deletion && (
          <DialogContent
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              cancelDeletion.current?.focus({ preventScroll: true });
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const origin = deletionOrigin.current;
              deletionOrigin.current = null;
              if (document.querySelector('[role="dialog"],[role="alertdialog"]')) return;
              const fallback = ".space-usage .usage-heading button, .file-browser";
              const focus = origin?.isConnected && origin !== document.body && !origin.closest("[inert]")
                ? origin : document.querySelector<HTMLElement>(fallback);
              focus?.focus({ preventScroll: true });
            }}
            onEscapeKeyDown={(event) => { if (busy) event.preventDefault(); }}
            onPointerDownOutside={(event) => { if (busy) event.preventDefault(); }}
          >
            <DialogTitle>
              {deletion.errors ? "Deletion results" : deletion.permanent ? "Delete permanently?" : "Move to Trash?"}
            </DialogTitle>
            <DialogDescription>
              {deletion.errors ? "Frost reported a problem with the items below." : (
                <>
                  {deletion.items.length === 1 ? `“${deletion.items[0].name}”` : `${deletion.items.length} items`}
                  {deletion.permanent
                    ? " will be permanently deleted. Folders are deleted with all their contents. This cannot be undone."
                    : " will move to system Trash. You can restore items later."}
                </>
              )}
            </DialogDescription>
            {deletion.errors && (
              <ul className="deletion-errors" tabIndex={0} aria-label="Item errors">
                {deletion.errors.map(({ path, message }) => (
                  <li key={path}>
                    <strong>{path}</strong>
                    <span>{message}</span>
                  </li>
                ))}
              </ul>
            )}
            <div className="dialog-actions">
              <Button
                ref={cancelDeletion}
                type="button"
                variant="outline"
                disabled={!!busy}
                onClick={() => setDeletion(null)}
              >
                {deletion.errors ? "Close" : "Cancel"}
              </Button>
              {!deletion.errors && (
                <Button
                  type="button"
                  variant="danger"
                  disabled={!!busy}
                  onClick={() => void confirmDeletion()}
                >
                  {busy && <LoaderCircle size={15} className="spin" />}
                  {deletion.permanent ? "Delete permanently" : "Move to Trash"}
                </Button>
              )}
            </div>
          </DialogContent>
        )}
      </Dialog>
      <Dialog
        open={!!purgeItems}
        onOpenChange={(open) => {
          if (!open && !busy) setPurgeItems(null);
        }}
      >
        <DialogContent
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          <DialogTitle>
            {purgeItems?.length === 1 ? "Delete permanently?" : "Empty Trash?"}
          </DialogTitle>
          <DialogDescription>
            {purgeItems?.length === 1
              ? purgeItems[0].name
              : `${purgeItems?.length ?? 0} items will be permanently deleted.`}{" "}
            This cannot be undone.
          </DialogDescription>
          {purgeError && (
            <p className="form-error" role="alert">
              {purgeError}
            </p>
          )}
          <div className="dialog-actions">
            <Button
              variant="outline"
              disabled={!!busy}
              onClick={() => setPurgeItems(null)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={!!busy}
              onClick={() => void purgeTrash()}
            >
              {busy ? "Deleting…" : "Delete permanently"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      {changeKey && <ChangeKey onClose={() => setChangeKey(false)} />}
      {findOpen && (
        <FindPanel
          path={currentPath}
          home={session.home}
          hidden={hidden}
          onClose={() => setFindOpen(false)}
          onOpen={(result) => {
            setFindOpen(false);
            if (result.file.kind === "folder") go(result.file.path);
            else {
              setFindLine(
                result.line
                  ? { path: result.file.path, line: result.line }
                  : null,
              );
              setQuickLook(result.file);
            }
          }}
        />
      )}
      <QuickView
        file={quickLook}
        line={findLine?.path === quickLook?.path ? findLine?.line : undefined}
        files={quickViewFiles}
        onChange={(file) => {
          setFindLine(null);
          setQuickLook(file);
        }}
        onOpen={go}
        onCopyPath={copyPath}
        allowOpenWith={!showCollections}
        onEdit={browsingFiles ? (file) => { setEditor(file); setQuickLook(null); } : undefined}
      />
      <Dialog open={shortcuts} onOpenChange={setShortcuts}>
        <DialogContent>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>Navigation and file actions.</DialogDescription>
          <dl className="shortcut-list">
            {[
              ["Edit path", "/"],
              ["Filter folder", "F"],
              ["Find names or contents", "Ctrl / ⌘ K"],
              ["Toggle Quick View / open folder", "Space"],
              ["Rename selected item", "F2"],
              ["Show hidden files", "Ctrl / ⌘ Shift ."],
              ["Select all visible files", "Ctrl / ⌘ A"],
              ["Copy / cut", "Ctrl / ⌘ C / X"],
              ["Paste", "Ctrl / ⌘ V"],
              ["Move selection to Trash", "Delete"],
              ["Delete selection permanently", "Shift + Delete"],
              ["Extend selection", "Shift + click"],
              ["Add to selection", "Ctrl / ⌘ + click"],
              ["Close preview / clear selection", "Esc"],
            ].map(([label, key]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>
                  <kbd>{key}</kbd>
                </dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
      <Toaster
        theme={effectiveTheme}
        position="bottom-right"
        offset={{ bottom: 40, right: 20 }}
        visibleToasts={3}
      />
    </TooltipProvider>
  );
}
