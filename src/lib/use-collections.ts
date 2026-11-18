import { useCallback, useEffect, useRef, useState } from "react";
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
  const [revision, setRevision] = useState(0);
  const detailsRequest = useRef<AbortController>(null);
  const refresh = useCallback(() => {
    detailsRequest.current?.abort();
    setRevision((value) => value + 1);
  }, []);
  const current = catalog.items.find((item) => item.id === choice) ?? catalog.items[0];
  const id = current?.id;

  function select(next: string) {
    if (next !== id) detailsRequest.current?.abort();
    setChoice(next);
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
    detailsRequest.current = controller;
    setDetails((state) => ({ id: collectionId, data: state?.id === collectionId ? state.data : undefined, loading: true }));
    function update(events: CollectionEvent[]) {
      const metadata = new Map<string, CollectionMetadata>();
      let detail: CollectionDetail | undefined;
      for (const event of events) {
        if (event.type === "detail") detail = event.detail;
        else metadata.set(event.path, event.metadata);
      }
      setDetails((state) => {
        if (controller.signal.aborted || state?.id !== collectionId) return state;
        let data = state.data;
        if (detail) {
          const previous = new Map(data?.references.map((item) => [item.path, item]));
          data = {
            ...detail,
            references: detail.references.map((item) => previous.get(item.path) ?? item),
          };
        }
        if (!data || !metadata.size) return { ...state, data };
        const references = data.references.map((item) => {
          const result = metadata.get(item.path);
          return result ? { path: item.path, name: item.name, ...result } : item;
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

  return { catalog, current, details: details?.id === id ? details : undefined, select, refresh, created, deleted, removed };
}
