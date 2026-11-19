import { Layers, X } from "lucide-react";
import type { FileEntry } from "../../shared/types";
import { FileIcon } from "./file-icon";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "./ui/dialog";

export type ShelfEntry = Pick<FileEntry, "name" | "path" | "kind">;

export function FileShelf({ entries, open, setOpen, destination, busy, transferTooLarge, canAdd, add, remove, clear, transfer, save }: {
  entries: ReadonlyMap<string, ShelfEntry>;
  open: boolean;
  setOpen: (open: boolean) => void;
  destination?: string;
  busy: boolean;
  transferTooLarge: boolean;
  canAdd: boolean;
  add: () => void;
  remove: (path: string) => void;
  clear: () => void;
  transfer: (mode: "copy" | "move") => void;
  save: () => void;
}) {
  const count = entries.size;
  const canTransfer = !!count && !!destination && !busy && !transferTooLarge;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button className="shelf-trigger" aria-label={`Open shelf, ${count} ${count === 1 ? "file" : "files"}`}>
          <Layers size={13} /> Shelf ({count})
        </button>
      </DialogTrigger>
      {open && (
        <DialogContent className="file-shelf" onCloseAutoFocus={(event) => {
          if (document.querySelector('[role="dialog"]:not(.file-shelf)')) event.preventDefault();
        }}>
          <DialogTitle>File shelf</DialogTitle>
          <DialogDescription>
            {count ? `${count} ${count === 1 ? "file" : "files"} on the shelf until Frost locks.`
              : "Select files in a folder and choose Add to shelf."}
          </DialogDescription>
          <div className="shelf-tools">
            {canAdd && <Button size="sm" variant="outline" onClick={add}>Add selected files</Button>}
            {count > 0 && <Button size="sm" onClick={clear}>Clear shelf</Button>}
          </div>
          {count > 0 && (
            <>
              <ul className="shelf-files" aria-label="Files on shelf">
                {Array.from(entries.values(), ({ name, path, kind }) => (
                  <li key={path}>
                    <FileIcon kind={kind} />
                    <div><strong>{name}</strong><span>{path}</span></div>
                    <Button size="icon" aria-label={`Remove ${path} from shelf`} title="Remove from shelf" onClick={() => remove(path)}>
                      <X size={14} />
                    </Button>
                  </li>
                ))}
              </ul>
              <p className="shelf-destination">
                {destination ? <>Destination <strong>{destination}</strong></> : "Open a writable folder to copy or move these files."}
              </p>
              {transferTooLarge && (
                <p className="form-error" role="status">
                  This shelf exceeds the transfer limit. Remove entries to copy or move the files.
                </p>
              )}
              <div className="dialog-actions">
                <Button size="sm" variant="outline" onClick={save}>Save as collection</Button>
                <Button size="sm" variant="outline" disabled={!canTransfer} onClick={() => transfer("copy")}>Copy here</Button>
                <Button size="sm" variant="outline" disabled={!canTransfer} onClick={() => transfer("move")}>Move here</Button>
              </div>
            </>
          )}
        </DialogContent>
      )}
    </Dialog>
  );
}
