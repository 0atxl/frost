import { useEffect, useRef, useState, type FormEvent } from "react";
import { FolderOpen, FolderPlus, LoaderCircle, RefreshCw, ScanEye, Trash2, X } from "lucide-react";
import type { CollectionAddOutcome, CollectionReference, CollectionSummary } from "../../shared/collections";
import type { FileEntry } from "../../shared/types";
import { api } from "../lib/api";
import type { Catalog, Details } from "../lib/use-collections";
import { CachedThumbnail } from "./cached-thumbnail";
import { FileIcon } from "./file-icon";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { toast } from "./ui/notifications";
import { Tip } from "./ui/tooltip";

export function CollectionsPane({
  catalog, current, details, select, refresh, create, deleteCollection, removed, preview, reveal,
}: {
  catalog: Catalog;
  current?: CollectionSummary;
  details?: Details;
  select: (id: string) => void;
  refresh: () => void;
  create: () => void;
  deleteCollection: (collection: CollectionSummary) => void;
  removed: (id: string, path: string) => void;
  preview: (file: FileEntry) => void;
  reveal: (path: string, name: string) => void;
}) {
  const pane = useRef<HTMLElement>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const error = catalog.error || details?.error;
  const loading = catalog.loading || (!!current && (!details || details.loading));
  useEffect(() => {
    pane.current?.focus({ preventScroll: true });
  }, []);

  async function remove(item: CollectionReference) {
    if (!current || removing) return;
    const id = current.id;
    setRemoving(item.path);
    try {
      await api.removeCollectionReference(id, item.path);
      removed(id, item.path);
    } catch (error) {
      toast.error("Could not remove reference", { description: (error as Error).message });
    } finally {
      setRemoving(null);
    }
  }

  return (
    <section className="collections-view" aria-label="Collections" ref={pane} tabIndex={-1}>
      <div className="collections-toolbar">
        {current && (
          <select aria-label="Collection" value={current.id} onChange={(event) => select(event.target.value)}>
            {catalog.items.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        )}
        <Button size="sm" variant="outline" onClick={create}>
          <FolderPlus size={14} /> New collection
        </Button>
        <Tip label="Refresh collections">
          <Button size="icon" aria-label="Refresh collections" onClick={refresh} disabled={loading && !details?.data}>
            <RefreshCw />
          </Button>
        </Tip>
        {current && (
          <Tip label="Delete collection">
            <Button size="icon" aria-label={`Delete collection ${current.name}`} onClick={() => deleteCollection(current)}>
              <Trash2 />
            </Button>
          </Tip>
        )}
      </div>
      {error && <p className="collections-error" role="alert">{error}</p>}
      {loading && !details?.data && (
        <div className="collections-message" role="status"><LoaderCircle className="spin" size={14} /> Loading collections</div>
      )}
      {!loading && !error && !details?.data?.references.length && (
        <div className="collections-message">
          {current ? "Select files in a folder and choose Add to collection." : "Create a collection to group files from different folders."}
        </div>
      )}
      {!!details?.data?.references.length && (
        <div className="file-scroll collection-items">
          <ul>
            {details.data.references.map((item) => {
              const file = item.status === "available" ? item.file : undefined;
              return (
                <li className="collection-item" key={item.path}>
                  <span className="collection-icon" aria-hidden="true">
                    {file?.kind === "image" && file.extension !== "svg"
                      ? <CachedThumbnail file={file} />
                      : <FileIcon kind={file?.kind ?? "unknown"} size={20} />}
                  </span>
                  <div className="collection-item-info">
                    <strong>{item.name}</strong>
                    <span className="collection-path">{item.path}</span>
                    {item.status === "pending" && <span className="collection-path">Checking source…</span>}
                    {item.status === "missing" && <span className="collection-unavailable">Missing</span>}
                    {item.status === "inaccessible" && <span className="collection-unavailable">Inaccessible</span>}
                    {item.status === "unchecked" && <span className="collection-unavailable">Source could not be checked. Refresh to retry.</span>}
                  </div>
                  <div className="collection-item-actions">
                    {file && (
                      <>
                        <Tip label="Quick View">
                          <Button size="icon" aria-label={`Quick View ${item.name}`} onClick={() => preview(file)}>
                            <ScanEye />
                          </Button>
                        </Tip>
                        <Tip label="Reveal in folder">
                          <Button size="icon" aria-label={`Reveal ${item.name} in folder`} onClick={() => reveal(item.path, item.name)}>
                            <FolderOpen />
                          </Button>
                        </Tip>
                      </>
                    )}
                    <Tip label="Remove reference">
                      <Button size="icon" aria-label={`Remove reference to ${item.name}`} disabled={!!removing} onClick={() => void remove(item)}>
                        {removing === item.path ? <LoaderCircle className="spin" /> : <X />}
                      </Button>
                    </Tip>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

export type CollectionAction =
  | { type: "create" }
  | { type: "add"; paths: string[] }
  | { type: "delete"; collection: CollectionSummary };

export function CollectionDialog({ action, catalog, refresh, close, created, deleted, added }: {
  action: CollectionAction;
  catalog: Catalog;
  refresh: () => void;
  close: () => void;
  created: (collection: CollectionSummary) => void;
  deleted: (id: string) => void;
  added: (id: string) => void;
}) {
  const [name, setName] = useState("");
  const [choice, setChoice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [outcome, setOutcome] = useState<CollectionAddOutcome>();
  const interruption = outcome?.interruption;
  const failures = outcome?.errors ?? [];
  const finishedWithErrors = failures.length > 0 && !interruption;
  const selecting = action.type === "add";
  const deleting = action.type === "delete";
  const destination = choice ?? catalog.items[0]?.id ?? "";
  const missingDestination = selecting && !!destination && !catalog.items.some((item) => item.id === destination);
  const needsName = action.type === "create" || (selecting && !destination);
  const waiting = selecting && !catalog.items.length && catalog.loading;
  const catalogError = selecting ? catalog.error : undefined;
  const count = selecting ? action.paths.length : 0;
  const title = deleting ? "Delete collection?" : selecting ? "Add to collection" : "New collection";
  const disabled = busy || waiting || !!catalogError || missingDestination || (needsName && !name.trim());

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || finishedWithErrors) return;
    setError("");
    setBusy(true);
    try {
      if (action.type === "delete") {
        await api.deleteCollection(action.collection.id);
        deleted(action.collection.id);
      } else {
        let id = destination;
        if (needsName) {
          const collection = await api.createCollection(name);
          id = collection.id;
          setChoice(id);
          created(collection);
        }
        if (action.type === "add") {
          setChoice(id);
          const result = await api.addToCollection(id, action.paths);
          added(id);
          if (result.interruption || result.errors.length) {
            setOutcome(result);
            return;
          }
          if (result.added)
            toast.success(`${result.added} ${result.added === 1 ? "file" : "files"} added to collection`);
          else
            toast("The selected files are already in this collection");
        }
      }
      close();
    } catch (error) {
      setError((error as Error).message);
      if (selecting) refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <DialogContent showCloseButton={false}>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>
          {deleting ? `Delete “${action.collection.name}” and its saved references.`
            : selecting ? `Save ${count} ${count === 1 ? "file reference" : "file references"}.`
              : "Choose a name for your collection."}
        </DialogDescription>
        <form onSubmit={submit}>
          {waiting && <p className="collection-dialog-status" role="status">Loading collections…</p>}
          {catalogError && (
            <p className="form-error" role="alert">{catalogError} <Button size="sm" onClick={refresh} type="button">Try again</Button></p>
          )}
          {selecting && !waiting && !catalogError && !outcome && (
            <label className="dialog-field">
              Collection
              <select value={destination} disabled={busy} onChange={(event) => setChoice(event.target.value)}>
                {missingDestination && <option value={destination} disabled>Collection unavailable</option>}
                {catalog.items.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                <option value="">New collection…</option>
              </select>
            </label>
          )}
          {needsName && !waiting && !catalogError && !outcome && (
            <label className="dialog-field">
              Collection name
              <input value={name} required maxLength={100} disabled={busy} onChange={(event) => setName(event.target.value)} />
            </label>
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
          {outcome && (
            <p className="collection-dialog-status" role="status">
              {outcome.added} confirmed {outcome.added === 1 ? "addition" : "additions"}.
            </p>
          )}
          {interruption && (
            <div className="form-error" role="alert">
              <p>{interruption.message}</p>
              <p>
                Frost could not confirm the request for {interruption.unconfirmed} {interruption.unconfirmed === 1 ? "file" : "files"}.
                {" "}{interruption.notSubmitted} {interruption.notSubmitted === 1 ? "file was" : "files were"} never submitted.
              </p>
              {missingDestination && <p>The collection is unavailable.</p>}
            </div>
          )}
          {!!failures.length && (
            <ul className="collection-errors" tabIndex={0} aria-label="Files that could not be added">
              {failures.map(({ path, message }) => <li key={path}><strong>{path}</strong><span>{message}</span></li>)}
            </ul>
          )}
          <div className="dialog-actions">
            <Button type="button" variant="outline" onClick={close} disabled={busy}>
              {outcome ? "Close" : "Cancel"}
            </Button>
            {!finishedWithErrors && (
              <Button type="submit" variant={deleting ? "danger" : "default"} disabled={disabled}>
                {busy && <LoaderCircle size={14} className="spin" />}
                {deleting ? "Delete collection" : interruption ? "Retry add" : selecting ? needsName ? "Create and add" : "Add files" : "Create collection"}
              </Button>
            )}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
