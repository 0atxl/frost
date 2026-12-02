import { useEffect, useRef, useState, type FormEvent } from "react";
import { FolderOpen, FolderPlus, ListFilter, LoaderCircle, Pencil, RefreshCw, ScanEye, Tag, Trash2, X } from "lucide-react";
import {
  MAX_COLLECTION_LABEL_LENGTH, type CollectionAddOutcome, type CollectionReference,
  type CollectionSummary, type SavedCollectionFilter,
} from "../../shared/collections";
import type { FileEntry } from "../../shared/types";
import { api } from "../lib/api";
import type { Catalog, Details } from "../lib/use-collections";
import { CachedThumbnail } from "./cached-thumbnail";
import { CollectionFilterDialog, type FilterAction } from "./collection-filter-dialog";
import { FileIcon } from "./file-icon";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { toast } from "./ui/notifications";
import { Tip } from "./ui/tooltip";

export function CollectionsPane({
  catalog, current, details, select, refresh, create, deleteCollection, removed, preview, reveal,
  references, labelFilter, labelOptions, setLabelFilter, labelsChanged, savedFilter, folderChoices, saved, deletedFilter,
}: {
  catalog: Catalog;
  current?: CollectionSummary;
  savedFilter?: SavedCollectionFilter;
  folderChoices: { name: string; path: string }[];
  saved: (filter: SavedCollectionFilter) => void;
  deletedFilter: (id: string) => void;
  details?: Details;
  references?: CollectionReference[];
  labelFilter: string;
  labelOptions: string[];
  setLabelFilter: (label: string) => void;
  labelsChanged: (path: string, labels: string[]) => void;
  select: (id: string) => void;
  refresh: () => void;
  create: () => void;
  deleteCollection: (collection: CollectionSummary) => void;
  removed: (id: string, path: string) => void;
  preview: (file: FileEntry) => void;
  reveal: (path: string, name: string) => void;
}) {
  const pane = useRef<HTMLElement>(null);
  const labelButton = useRef<HTMLButtonElement>(null);
  const filterButton = useRef<HTMLButtonElement>(null);
  const [filterAction, setFilterAction] = useState<FilterAction>();
  const [labelTarget, setLabelTarget] = useState<{ id: string; path: string }>();
  const [removing, setRemoving] = useState<string | null>(null);
  const labeledItem = labelTarget && labelTarget.id === current?.id
    ? details?.data?.references.find((item) => item.path === labelTarget.path)
    : undefined;
  const error = catalog.error || details?.error;
  const selected = savedFilter ?? current;
  const loadingDetails = !!selected && (!details || details.loading);
  const loading = catalog.loading || loadingDetails;
  const folderErrors = details?.folderErrors;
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

  function openFilterAction(button: HTMLButtonElement, action: FilterAction) {
    filterButton.current = button;
    setFilterAction(action);
  }

  return (
    <section className="collections-view" aria-label="Collections" ref={pane} tabIndex={-1}>
      <div className="collections-toolbar">
        {selected && (
          <select aria-label="Collection or saved filter" value={selected.id} onChange={(event) => select(event.target.value)}>
            {!!catalog.items.length && (
              <optgroup label="Collections">
                {catalog.items.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </optgroup>
            )}
            {!!catalog.filters.length && (
              <optgroup label="Saved filters">
                {catalog.filters.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </optgroup>
            )}
          </select>
        )}
        {current && (
          <select aria-label="Filter by label" value={labelFilter} onChange={(event) => setLabelFilter(event.target.value)} disabled={!labelOptions.length}>
            <option value="">All labels</option>
            {labelOptions.map((label) => <option key={label} value={label}>{label}</option>)}
          </select>
        )}
        <Button size="sm" variant="outline" onClick={create}>
          <FolderPlus size={14} /> New collection
        </Button>
        <Button size="sm" variant="outline" onClick={(event) => openFilterAction(event.currentTarget, { type: "create" })}>
          <ListFilter size={14} /> New saved filter
        </Button>
        <Tip label={savedFilter ? "Refresh filter" : "Refresh collections"}>
          <Button size="icon" aria-label={savedFilter ? "Refresh filter" : "Refresh collections"} onClick={refresh} disabled={!savedFilter && loading && !details?.data}>
            <RefreshCw />
          </Button>
        </Tip>
        {savedFilter && (
          <>
            <Tip label="Edit filter">
              <Button size="icon" aria-label={`Edit filter ${savedFilter.name}`} onClick={(event) => openFilterAction(event.currentTarget, { type: "edit", filter: savedFilter })}>
                <Pencil />
              </Button>
            </Tip>
            <Tip label="Delete filter">
              <Button size="icon" aria-label={`Delete filter ${savedFilter.name}`} onClick={(event) => openFilterAction(event.currentTarget, { type: "delete", filter: savedFilter })}>
                <Trash2 />
              </Button>
            </Tip>
          </>
        )}
        {current && (
          <Tip label="Delete collection">
            <Button size="icon" aria-label={`Delete collection ${current.name}`} onClick={() => deleteCollection(current)}>
              <Trash2 />
            </Button>
          </Tip>
        )}
      </div>
      {error && <p className="collections-error" role="alert">{error}</p>}
      {savedFilter && (
        <p className="collection-filter-scope">
          {savedFilter.folders.length} {savedFilter.folders.length === 1 ? "folder" : "folders"} selected.
          {" "}{savedFilter.includeSubfolders ? "Subfolders included." : "Direct files only."}
        </p>
      )}
      {!!folderErrors?.length && (
        <div className="collection-filter-errors" role="status">
          <p>Some folders could not be fully scanned.</p>
          <ul>
            {folderErrors.map(({ path, message }) => <li key={`${path}\0${message}`}><strong>{path}</strong> · {message}</li>)}
          </ul>
        </div>
      )}
      {savedFilter && loadingDetails ? (
        <div className="collection-filter-progress" role="status"><LoaderCircle className="spin" size={14} /> Scanning folders…</div>
      ) : !savedFilter && loading && !details?.data && (
        <div className="collections-message" role="status"><LoaderCircle className="spin" size={14} /> Loading collections</div>
      )}
      {details?.data && labelFilter && !references?.length ? (
        <div className="collections-message" role="status">No files labeled “{labelFilter}”.</div>
      ) : !loading && !error && !references?.length && (
        <div className="collections-message">
          {savedFilter ? (folderErrors?.length ? "No matches in the files scanned." : "No matching files.")
            : current ? "Select files in a folder and choose Add to collection."
              : "Create a collection or save a filter for files across folders."}
        </div>
      )}
      {selected && !!references?.length && (
        <div className="file-scroll collection-items">
          <ul>
            {references.map((item) => {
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
                    {!!item.labels.length && (
                      <ul className="collection-labels" aria-label="Labels">
                        {item.labels.map((label) => <li className="collection-label" key={label}>{label}</li>)}
                      </ul>
                    )}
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
                    {current && (
                      <>
                        <Tip label="Edit labels">
                          <Button size="icon" aria-label={`Edit labels for ${item.name}`} onClick={(event) => {
                            labelButton.current = event.currentTarget;
                            setLabelTarget({ id: current.id, path: item.path });
                          }}>
                            <Tag />
                          </Button>
                        </Tip>
                        <Tip label="Remove reference">
                          <Button size="icon" aria-label={`Remove reference to ${item.name}`} disabled={!!removing} onClick={() => void remove(item)}>
                            {removing === item.path ? <LoaderCircle className="spin" /> : <X />}
                          </Button>
                        </Tip>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {current && labeledItem && (
        <CollectionLabelsDialog
          collection={current.id}
          item={labeledItem}
          labelsChanged={labelsChanged}
          close={() => setLabelTarget(undefined)}
          restoreFocus={(event) => {
            event.preventDefault();
            const target = labelButton.current?.isConnected ? labelButton.current : pane.current;
            target?.focus({ preventScroll: true });
          }}
        />
      )}
      {filterAction && (
        <CollectionFilterDialog
          action={filterAction}
          folderChoices={folderChoices}
          labels={catalog.labels}
          saved={saved}
          deleted={deletedFilter}
          close={() => setFilterAction(undefined)}
          restoreFocus={(event) => {
            event.preventDefault();
            const target = filterButton.current?.isConnected ? filterButton.current : pane.current;
            target?.focus({ preventScroll: true });
          }}
        />
      )}
    </section>
  );
}

function CollectionLabelsDialog({ collection, item, labelsChanged, close, restoreFocus }: {
  collection: string;
  item: CollectionReference;
  labelsChanged: (path: string, labels: string[]) => void;
  close: () => void;
  restoreFocus: (event: Event) => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function setLabel(label: string, present: boolean) {
    if (busy || !label.trim()) return;
    setBusy(true);
    setError("");
    try {
      const result = await api.setCollectionLabel(collection, item.path, label, present);
      labelsChanged(item.path, result.labels);
      if (present) setName("");
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <DialogContent showCloseButton={false} onCloseAutoFocus={restoreFocus}>
        <DialogTitle>Edit labels</DialogTitle>
        <DialogDescription>{item.name}</DialogDescription>
        <form onSubmit={(event) => { event.preventDefault(); void setLabel(name, true); }}>
          <label className="dialog-field">
            Label name
            <input value={name} maxLength={MAX_COLLECTION_LABEL_LENGTH} readOnly={busy} onChange={(event) => setName(event.target.value)} />
          </label>
          {!!item.labels.length && (
            <ul className="collection-labels" aria-label="Assigned labels">
              {item.labels.map((label) => (
                <li className="collection-label" key={label}>
                  <span>{label}</span>
                  <Button size="icon" type="button" aria-label={`Remove label ${label}`} disabled={busy} onClick={() => void setLabel(label, false)}>
                    <X />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="dialog-actions">
            <Button type="button" variant="outline" disabled={busy} onClick={close}>Done</Button>
            <Button type="submit" disabled={busy || !name.trim()}>Add label</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export type CollectionAction =
  | { type: "create" }
  | { type: "add" | "save-shelf"; paths: string[] }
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
  const request = useRef<AbortController>(null);
  useEffect(() => () => request.current?.abort(), []);
  const interruption = outcome?.interruption;
  const failures = outcome?.errors ?? [];
  const finishedWithErrors = failures.length > 0 && !interruption;
  const selecting = action.type === "add";
  const savingShelf = action.type === "save-shelf";
  const deleting = action.type === "delete";
  const destination = choice ?? (selecting ? catalog.items[0]?.id ?? "" : "");
  const missingDestination = selecting && !!destination && !catalog.items.some((item) => item.id === destination);
  const needsName = action.type === "create" || ((selecting || savingShelf) && !destination);
  const waiting = selecting && !catalog.items.length && catalog.loading;
  const catalogError = selecting ? catalog.error : undefined;
  const count = selecting || savingShelf ? action.paths.length : 0;
  const title = {
    "save-shelf": "Save as collection", add: "Add to collection", create: "New collection", delete: "Delete collection?",
  }[action.type];
  const submitLabel = {
    "save-shelf": "Save collection", add: needsName ? "Create and add" : "Add files",
    create: "Create collection", delete: "Delete collection",
  }[action.type];
  const disabled = busy || waiting || !!catalogError || missingDestination || (needsName && !name.trim());
  const issues = [...failures];
  if (interruption) {
    for (const path of interruption.unconfirmed) issues.push({ path, message: "Save unconfirmed" });
    for (const path of interruption.notSubmitted) issues.push({ path, message: "Never submitted" });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || finishedWithErrors || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setBusy(true);
    try {
      if (action.type === "delete") {
        await api.deleteCollection(action.collection.id);
        deleted(action.collection.id);
      } else {
        let id = destination;
        if (needsName) {
          const collection = await api.createCollection(name, controller.signal);
          if (controller.signal.aborted) return;
          id = collection.id;
          setChoice(id);
          created(collection);
        }
        if (action.type === "add" || action.type === "save-shelf") {
          setChoice(id);
          const paths = interruption ? issues.map((item) => item.path) : action.paths;
          const result = await api.addToCollection(id, paths, controller.signal);
          if (controller.signal.aborted) return;
          result.added += outcome?.added ?? 0;
          added(id);
          if (result.interruption || result.errors.length) {
            setOutcome(result);
            return;
          }
          if (savingShelf)
            toast.success(`Saved ${count} ${count === 1 ? "file" : "files"} to “${name.trim()}”`);
          else if (result.added)
            toast.success(`${result.added} ${result.added === 1 ? "file" : "files"} added to collection`);
          else
            toast("The selected files are already in this collection");
        }
      }
      close();
    } catch (error) {
      if (controller.signal.aborted) return;
      setError((error as Error).message);
      if (selecting) refresh();
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <DialogContent showCloseButton={false}>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>
          {deleting ? `Delete “${action.collection.name}” and its saved references.`
            : savingShelf ? `Save ${count} shelf ${count === 1 ? "file" : "files"} in a new manual collection.`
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
              {savingShelf ? `${count - issues.length} of ${count} confirmed in “${name.trim()}”.`
                : `${outcome.added} confirmed ${outcome.added === 1 ? "addition" : "additions"}.`}
            </p>
          )}
          {interruption && (
            <div className="form-error" role="alert">
              <p>{interruption.message}</p>
              <p>
                Frost could not confirm the request for {interruption.unconfirmed.length} {interruption.unconfirmed.length === 1 ? "file" : "files"}.
                {" "}{interruption.notSubmitted.length} {interruption.notSubmitted.length === 1 ? "file was" : "files were"} never submitted.
              </p>
              {missingDestination && <p>The collection is unavailable.</p>}
            </div>
          )}
          {!!issues.length && (
            <ul className="collection-errors" tabIndex={0} aria-label="Files with incomplete or unconfirmed saves">
              {issues.map(({ path, message }) => <li key={path}><strong>{path}</strong><span>{message}</span></li>)}
            </ul>
          )}
          <div className="dialog-actions">
            <Button type="button" variant="outline" onClick={close} disabled={busy}>
              {outcome ? "Close" : "Cancel"}
            </Button>
            {!finishedWithErrors && (
              <Button type="submit" variant={deleting ? "danger" : "default"} disabled={disabled}>
                {busy && <LoaderCircle size={14} className="spin" />}
                {interruption ? "Retry add" : submitLabel}
              </Button>
            )}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
