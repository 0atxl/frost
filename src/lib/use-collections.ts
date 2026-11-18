import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CollectionDetail, CollectionEvent, CollectionMetadata, CollectionSummary } from "../../shared/collections";
import { api } from "./api";

export interface Catalog {
  items: CollectionSummary[];
  loading: boolean;
  error?: string;
}

export interface Details {
  id: string;
  data?: CollectionDetail;
  loading: boolean;
  error?: string;
}

export function useCollections(enabled: boolean, showing: boolean, fileRevision: number) {
  const [catalog, setCatalog] = useState<Catalog>({ items: [], loading: true });
  const [details, setDetails] = useState<Details>();
  const [choice, setChoice] = useState("");
  const [filter, setFilter] = useState<{ id: string; label: string }>();
  const [revision, setRevision] = useState(0);
  const detailsRequest = useRef<{ controller: AbortController; receivedDetail: boolean }>(null);
  const refresh = useCallback(() => {
    detailsRequest.current?.controller.abort();
    setRevision((value) => value + 1);
  }, []);
  const current = catalog.items.find((item) => item.id === choice) ?? catalog.items[0];
  const id = current?.id;
  const currentDetails = details?.id === id ? details : undefined;
  const references = currentDetails?.data?.references;
  const labelFilter = filter?.id === id ? filter?.label ?? "" : "";
  const labelOptions = useMemo(() => {
    const names = new Set(references?.flatMap((item) => item.labels));
    if (labelFilter) names.add(labelFilter);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [references, labelFilter]);
  const visibleReferences = useMemo(() => labelFilter
    ? references?.filter((item) => item.labels.includes(labelFilter))
    : references, [references, labelFilter]);

  function select(next: string) {
    if (next !== id) {
      detailsRequest.current?.controller.abort();
      setFilter(undefined);
    }
    setChoice(next);
  }

  function setLabelFilter(label: string) {
    setFilter(id && label ? { id, label } : undefined);
  }

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setCatalog((state) => ({ items: state.items, loading: true }));
    void api.listCollections(controller.signal).then(
      (items) => {
        if (!controller.signal.aborted) setCatalog({ items, loading: false });
      },
      (error: Error) => {
        if (!controller.signal.aborted)
          setCatalog((state) => ({ ...state, loading: false, error: error.message }));
      },
    );
    return () => controller.abort();
  }, [enabled, revision]);

  useEffect(() => {
    if (!showing || !id) return;
    const collectionId = id;
    const controller = new AbortController();
    const request = { controller, receivedDetail: false };
    detailsRequest.current = request;
    setDetails((state) => ({ id: collectionId, data: state?.id === collectionId ? state.data : undefined, loading: true }));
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
        const data = state.data;
        const references = data?.references.map((item) =>
          item.status === "pending" ? { ...item, status: "unchecked" as const } : item);
        return { id: collectionId, loading: false, error, data: data && references ? { ...data, references } : data };
      });
    }
    void api.collection(collectionId, controller.signal, update).then(() => finish(), (error: Error) => finish(error.message));
    return () => {
      controller.abort();
      detailsRequest.current = null;
    };
  }, [showing, id, revision, fileRevision]);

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
    setDetails((state) => {
      if (!state?.data) return state;
      const references = state.data.references.map((item) => item.path === source ? { ...item, labels } : item);
      return { ...state, data: { ...state.data, references } };
    });
  }

  return {
    catalog, current, details: currentDetails, select, refresh, created, deleted, removed,
    labelFilter, labelOptions, setLabelFilter, visibleReferences, labelsChanged,
  };
}
