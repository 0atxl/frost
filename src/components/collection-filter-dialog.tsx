import { useEffect, useState, type FormEvent } from "react";
import { LoaderCircle } from "lucide-react";
import { COLLECTION_FILTER_KINDS, type CollectionFilterSettings, type SavedCollectionFilter } from "../../shared/collections";
import { api } from "../lib/api";
import { Button } from "./ui/button";
import { FolderOpen } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

export type FilterAction = { type: "create" } | { type: "edit" | "delete"; filter: SavedCollectionFilter };

const recentFilterPresets = [
  { name: "Recent PDFs", kind: "pdf" },
  { name: "Recent photos", kind: "image" },
] as const;

export function CollectionFilterDialog({ action, folderChoices, labels, saved, deleted, close, restoreFocus }: {
  action: FilterAction;
  folderChoices: { name: string; path: string }[];
  labels: string[];
  saved: (filter: SavedCollectionFilter) => void;
  deleted: (id: string) => void;
  close: () => void;
  restoreFocus: (event: Event) => void;
}) {
  const filter = action.type === "create" ? undefined : action.filter;
  const deleting = action.type === "delete";
  const [name, setName] = useState(filter?.name ?? "");
  const [folders, setFolders] = useState(filter?.folders ?? []);
  const [includeSubfolders, setIncludeSubfolders] = useState(filter?.includeSubfolders ?? false);
  const [folderPath, setFolderPath] = useState("");
  const [picking, setPicking] = useState(false);
  const [kind, setKind] = useState<NonNullable<CollectionFilterSettings["kind"]> | "">(filter?.kind ?? "");
  const [days, setDays] = useState(filter?.modifiedWithinDays?.toString() ?? "");
  const [label, setLabel] = useState(filter?.label ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const draftPath = folderPath.trim() ? folderPath : "";
  const modifiedWithinDays = days ? Number(days) : undefined;
  const validDays = modifiedWithinDays === undefined || (Number.isSafeInteger(modifiedWithinDays) && modifiedWithinDays > 0);
  const choices = new Map<string, string>();
  for (const folder of folderChoices) {
    if (!choices.has(folder.path)) choices.set(folder.path, folder.name);
  }
  for (const path of folders) {
    if (!choices.has(path)) choices.set(path, path);
  }

  function applyPreset(preset: (typeof recentFilterPresets)[number]) {
    setName(preset.name);
    setKind(preset.kind);
    setDays("30");
  }

  function toggleFolder(path: string, checked: boolean) {
    setFolders((current) => checked ? [...new Set([...current, path])] : current.filter((item) => item !== path));
  }

  function addFolder() {
    if (!draftPath || busy) return;
    toggleFolder(draftPath, true);
    setFolderPath("");
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const selected = draftPath ? [...new Set([...folders, draftPath])] : folders;
    if (!deleting && (!name.trim() || !selected.length || !validDays)) return;
    setBusy(true);
    setError("");
    try {
      if (action.type === "delete") {
        await api.deleteCollectionFilter(action.filter.id);
        deleted(action.filter.id);
      } else {
        saved(await api.saveCollectionFilter({
          name, folders: selected, includeSubfolders, kind: kind || undefined, modifiedWithinDays, label: label || undefined,
        }, filter?.id));
      }
      close();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <DialogContent showCloseButton={false} onCloseAutoFocus={restoreFocus}>
        <DialogTitle>{deleting ? "Delete saved filter?" : filter ? "Edit saved filter" : "New saved filter"}</DialogTitle>
        <DialogDescription>
          {deleting ? `Delete the saved filter “${filter?.name}”.`
            : "Each file must match every rule you set."}
        </DialogDescription>
        <form onSubmit={submit}>
          {!deleting && (
            <>
              {action.type === "create" && (
                <fieldset className="dialog-field" disabled={busy}>
                  <legend>Presets (optional)</legend>
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    {recentFilterPresets.map((preset) => (
                      <Button key={preset.kind} type="button" size="sm" variant="outline" onClick={() => applyPreset(preset)}>
                        {preset.name}
                      </Button>
                    ))}
                  </div>
                </fieldset>
              )}
              <label className="dialog-field">
                Filter name
                <input value={name} required maxLength={100} readOnly={busy} onChange={(event) => setName(event.target.value)} />
              </label>
              <fieldset className="collection-filter-folders" disabled={busy}>
                <legend>Folders</legend>
                {!!choices.size && (
                  <div className="collection-filter-choices">
                    {[...choices].map(([path, name]) => (
                      <label key={path}>
                        <input type="checkbox" checked={folders.includes(path)} onChange={(event) => toggleFolder(path, event.target.checked)} />
                        <span title={path}>{name}</span>
                      </label>
                    ))}
                  </div>
                )}
                <Button size="sm" type="button" variant="outline" aria-expanded={picking}
                  onClick={()=>setPicking(old=>!old)}><FolderOpen/>{picking?"Close picker":"Browse folders"}</Button>
                {picking && <FolderPicker start={folderChoices.find(c=>c.name==="Current folder")?.path ?? folderChoices[0]?.path ?? "/"}
                  add={path=>{toggleFolder(path,true);setPicking(false);}}/>}
                <div className="collection-filter-path">
                  <label className="dialog-field">
                    Folder path
                    <input
                      value={folderPath}
                      placeholder="/path/to/folder"
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(event) => setFolderPath(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          addFolder();
                        }
                      }}
                    />
                  </label>
                  <Button size="sm" variant="outline" type="button" disabled={!draftPath || busy} onClick={addFolder}>Add folder</Button>
                </div>
                <label className="mt-2 flex min-h-6 items-center gap-2 text-(--text)">
                  <input type="checkbox" className="accent-(--accent)" checked={includeSubfolders} onChange={(event) => setIncludeSubfolders(event.target.checked)} />
                  Include subfolders
                </label>
              </fieldset>
              <label className="dialog-field">
                File kind
                <select value={kind} disabled={busy} onChange={(event) => setKind(event.target.value as typeof kind)}>
                  <option value="">Any kind</option>
                  {Object.entries(COLLECTION_FILTER_KINDS).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
                </select>
              </label>
              <label className="dialog-field">
                Modified in the last (days)
                <input type="number" min={1} step={1} placeholder="Any date" value={days} readOnly={busy} onChange={(event) => setDays(event.target.value)} />
              </label>
              <label className="dialog-field">
                Label
                <select value={label} disabled={busy} onChange={(event) => setLabel(event.target.value)}>
                  <option value="">Any label</option>
                  {label && !labels.includes(label) && <option value={label}>{label} · unassigned</option>}
                  {labels.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
              </label>
            </>
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="dialog-actions">
            <Button type="button" variant="outline" disabled={busy} onClick={close}>Cancel</Button>
            <Button
              type="submit"
              variant={deleting ? "danger" : "default"}
              disabled={busy || (!deleting && (!name.trim() || (!folders.length && !draftPath) || !validDays))}
            >
              {busy && <LoaderCircle size={14} className="spin" />}
              {deleting ? "Delete filter" : "Save filter"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function FolderPicker({start,add}:{start:string;add:(path:string)=>void}) {
  const [path,setPath]=useState(start);
  const [listing,setListing]=useState<import("../../shared/types").DirectoryListing>();
  const [error,setError]=useState("");
  useEffect(()=>{
    const request=new AbortController();
    setListing(undefined);
    setError("");
    api.list(path,false,AbortSignal.any([request.signal,AbortSignal.timeout(15000)])).then(data=>{
      if(!request.signal.aborted)setListing(data);
    }).catch(error=>{if(!request.signal.aborted)setError(error.message);});
    return ()=>request.abort();
  },[path]);
  const children=listing?.entries.filter(e=>e.kind==="folder"&&!e.isSymlink&&e.accessible)
    .sort((a,b)=>a.name.localeCompare(b.name));
  return <div className="folder-picker">
    <span>{path}</span>
    {error?<p role="alert">{error}</p>:listing?<>
      <div className="folder-choices">
        {listing.parent && <Button size="sm" type="button" onClick={()=>setPath(listing.parent!)}>↑ Parent folder</Button>}
        {children?.map(c=><Button key={c.path} size="sm" type="button" onClick={()=>setPath(c.path)}><FolderOpen/>{c.name}</Button>)}
      </div>
      <Button size="sm" variant="outline" type="button" onClick={()=>add(listing.path)}>Choose this folder</Button>
    </>:<span role="status">Loading folders…</span>}
  </div>;
}
