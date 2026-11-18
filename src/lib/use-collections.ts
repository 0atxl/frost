import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CollectionCatalog, CollectionDetail, CollectionEvent, CollectionFilterEvent, CollectionFolderError,
  CollectionMetadata, CollectionSummary, SavedCollectionFilter,
} from "../../shared/collections";
import { api } from "./api";
import { readStorage, writeStorage } from "./utils";

export interface Catalog extends CollectionCatalog {
  loading: boolean;
  error?: string;
}

export interface Details {
  id: string;
  data?: Pick<CollectionDetail, "references" | "count">;
  folderErrors?: CollectionFolderError[];
  loading: boolean;
  error?: string;
}

const COLLECTION_CHOICE_KEY = "frost:collections-choice";

export function useCollections(enabled: boolean, showing: boolean, fileRevision: number) {
  const [catalog, setCatalog] = useState<Catalog>({ items: [], filters: [], labels: [], loading: true });
  const [details, setDetails] = useState<Details>();
  const [choice, setChoice] = useState(() => readStorage(COLLECTION_CHOICE_KEY, ""));
  const [filter, setFilter] = useState<{ id: string; label: string }>();
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [revision, setRevision] = useState(0);
  const catalogRequest = useRef<AbortController>(null);
  const detailsRequest = useRef<{ controller: AbortController; receivedDetail: boolean }>(null);
  const refreshCatalog = useCallback(() => {
    catalogRequest.current?.abort();
    setCatalogRevision((value) => value + 1);
  }, []);
  const refresh = useCallback(() => {
    refreshCatalog();
    detailsRequest.current?.controller.abort();
    setRevision((value) => value + 1);
  }, [refreshCatalog]);
  const chosenFilter = catalog.filters.find((item) => item.id === choice);
  const current = chosenFilter ? undefined : catalog.items.find((item) => item.id === choice) ?? catalog.items[0];
  const savedFilter = chosenFilter ?? (current ? undefined : catalog.filters[0]);
  const isSavedFilter = !!savedFilter;
  const id = current?.id ?? savedFilter?.id;
  const currentDetails = details?.id === id ? details : undefined;
  const references = currentDetails?.data?.references;
  const labelFilter = !isSavedFilter && filter?.id === id ? filter?.label ?? "" : "";
  const sourceRevision = isSavedFilter ? undefined : fileRevision;
  const labelOptions = useMemo(() => {
    if (isSavedFilter) return [];
    const names = new Set(references?.flatMap((item) => item.labels));
    if (labelFilter) names.add(labelFilter);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [isSavedFilter, references, labelFilter]);
  const visibleReferences = useMemo(() => labelFilter
    ? references?.filter((item) => item.labels.includes(labelFilter))
    : references, [references, labelFilter]);

  function select(next: string) {
    if (next !== id) {
      detailsRequest.current?.controller.abort();
      setFilter(undefined);
    }
    setChoice(next);
    writeStorage(COLLECTION_CHOICE_KEY, next);
  }

  function setLabelFilter(label: string) {
    setFilter(id && label ? { id, label } : undefined);
  }

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    catalogRequest.current = controller;
    setCatalog((state) => ({ ...state, error: undefined, loading: true }));
    void api.listCollections(controller.signal).then(
      (catalog) => {
        if (!controller.signal.aborted) setCatalog({ ...catalog, loading: false });
      },
      (error: Error) => {
        if (!controller.signal.aborted)
          setCatalog((state) => ({ ...state, loading: false, error: error.message }));
      },
    );
    return () => {
      controller.abort();
      catalogRequest.current = null;
    };
  }, [enabled, catalogRevision]);

  useEffect(() => {
    if (!enabled || !showing || !id) return;
    const collectionId = id;
    const controller = new AbortController();
    const request = { controller, receivedDetail: false };
    detailsRequest.current = request;
    setDetails((state) => ({
      id: collectionId,
      data: !isSavedFilter && state?.id === collectionId ? state.data : undefined,
      loading: true,
    }));
    function updateFilter(events: CollectionFilterEvent[]) {
      const entries = events.flatMap((event) => event.type === "matches" ? event.entries : []);
      const folderErrors = events.flatMap((event) => event.type === "folder-error" ? [event.folder] : []);
      setDetails((state) => {
        if (controller.signal.aborted || state?.id !== collectionId) return state;
        const references = entries.length ? [...(state.data?.references ?? []), ...entries] : state.data?.references ?? [];
        return {
          ...state,
          data: { count: references.length, references },
          folderErrors: folderErrors.length ? [...(state.folderErrors ?? []), ...folderErrors] : state.folderErrors,
        };
      });
    }
    function update(events: CollectionEvent[]) {
      const metadata = new Map<string, CollectionMetadata>();
      let detail: CollectionDetail | undefined;
      for (const event of events) {
        if (event.type === "detail") detail = event.detail;
        else metadata.set(event.path, event.metadata);
      }
      if (detail) request.receivedDetail = true;
      setDetails((state) => {
        if (controller.signal.aborted || state?.id !== collectionId) return state;
        let data = state.data;
        if (detail) {
          const previous = new Map(data?.references.map((item) => [item.path, item]));
          data = {
            ...detail,
            references: detail.references.map((item) => {
              const last = previous.get(item.path);
              return last ? { ...last, labels: item.labels } : item;
            }),
          };
        }
        if (!data || !metadata.size) return { ...state, data };
        const references = data.references.map((item) => {
          const result = metadata.get(item.path);
          return result ? { path: item.path, name: item.name, labels: item.labels, ...result } : item;
        });
        return { ...state, data: { ...data, references } };
      });
    }
    function finish(error?: string) {
      setDetails((state) => {
        if (controller.signal.aborted || state?.id !== collectionId) return state;
        if (isSavedFilter) return { ...state, loading: false, error };
        const data = state.data;
        const references = data?.references.map((item) =>
          item.status === "pending" ? { ...item, status: "unchecked" as const } : item);
        return { id: collectionId, loading: false, error, data: data && references ? { ...data, references } : data };
      });
    }
    const stream = isSavedFilter
      ? api.collectionFilter(collectionId, controller.signal, updateFilter)
      : api.collection(collectionId, controller.signal, update);
    void stream.then(() => finish(), (error: Error) => finish(error.message));
    return () => {
      controller.abort();
      detailsRequest.current = null;
    };
  }, [enabled, showing, id, isSavedFilter, revision, sourceRevision]);

  useEffect(() => {
    if (!showing) return;
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [showing, refresh]);

  function created(collection: CollectionSummary) {
    setCatalog((state) => ({ ...state, items: [...state.items, collection] }));
    select(collection.id);
    refresh();
  }

  function deleted(id: string) {
    setCatalog((state) => ({ ...state, items: state.items.filter((item) => item.id !== id) }));
    if (choice === id) select("");
    refresh();
  }

  function saved(savedFilter: SavedCollectionFilter) {
    setCatalog((state) => ({
      ...state,
      filters: state.filters.some((item) => item.id === savedFilter.id)
        ? state.filters.map((item) => item.id === savedFilter.id ? savedFilter : item)
        : [...state.filters, savedFilter],
    }));
    select(savedFilter.id);
    refresh();
  }

  function deletedFilter(id: string) {
    setCatalog((state) => ({ ...state, filters: state.filters.filter((item) => item.id !== id) }));
    if (choice === id) select("");
    refresh();
  }

  function removed(id: string, source: string) {
    refresh();
    setDetails((state) => {
      if (!state?.data || state.id !== id) return state;
      const references = state.data.references.filter((item) => item.path !== source);
      return { ...state, data: { ...state.data, references, count: references.length } };
    });
  }

  function labelsChanged(source: string, labels: string[]) {
    // A pending catalog snapshot may predate the write. Metadata updates carry no labels.
    if (detailsRequest.current && !detailsRequest.current.receivedDetail) refresh();
    else refreshCatalog();
    setDetails((state) => {
      if (!state?.data) return state;
      const references = state.data.references.map((item) => item.path === source ? { ...item, labels } : item);
      return { ...state, data: { ...state.data, references } };
    });
  }

  return {
    catalog, current, savedFilter, details: currentDetails, select, refresh, created, deleted, removed, saved, deletedFilter,
    labelFilter, labelOptions, setLabelFilter, visibleReferences, labelsChanged,
  };
}
