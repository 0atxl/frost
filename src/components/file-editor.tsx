import { useEffect, useRef, useState } from "react";
import type { FileEntry } from "../../shared/types";
import { editableText, type CopyEditorInfo, type ImageEdit, type PageEdit, type TextSnapshot } from "../../shared/editing";
import { api, fileUrl } from "@/lib/api";
import { ImageEditor } from "./image-editor";
import { PdfPageEditor } from "./pdf-page-editor";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { toast } from "./ui/notifications";

export function FileEditor({ file, refresh, close }: { file: FileEntry; refresh: () => void; close: () => void }) {
  const [info, setInfo] = useState<CopyEditorInfo | null>(null);
  const [base, setBase] = useState<TextSnapshot | null>(null);
  const [draft, setDraft] = useState("");
  const [conflict, setConflict] = useState<TextSnapshot | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState(false);
  const session = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const text = editableText(file);
  const dirty = !!base && (base.text !== draft || conflict !== null);
  useEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    const load = async () => {
      if (text) {
        const snapshot = await api.textEditor(file.path, controller.signal);
        if (!controller.signal.aborted) { setBase(snapshot); setDraft(snapshot.text); }
      } else {
        const metadata = await api.copyEditor(file.path, controller.signal);
        if (!controller.signal.aborted) setInfo(metadata);
      }
    };
    void load().catch((reason) => { if (!controller.signal.aborted) setError(reason.message); });
    return () => { controller.abort(); session.current = null; };
  }, [file.path, text]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function downloadDraft() {
    const url = URL.createObjectURL(new Blob([draft], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `draft-${file.name}`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async function save(edits?: ImageEdit | PageEdit[]) {
    const signal = session.current?.signal;
    if (!signal || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      let message: string;
      let warning: string | undefined;
      if (text && base) {
        const reply = await api.saveText(file.path, (conflict ?? base).version, draft, signal);
        if (signal.aborted) return;
        if (!reply.saved) { setConflict(reply.current); return; }
        message = `Saved ${file.name}`;
        warning = reply.warning;
      } else if (info && edits) {
        const copy = await api.saveEditedCopy(file.path, info.version, edits, signal);
        message = `Saved ${copy.name}`;
      } else return;
      if (!signal.aborted) {
        refresh();
        toast.success(message, warning ? { description: warning, duration: 15000 } : {});
        close();
      }
    } catch (reason) {
      if (!signal.aborted) setError((reason as Error).message);
    } finally {
      saving.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  const requestClose = () => {
    if (saving.current) return;
    if (dirty) setDiscard(true);
    else close();
  };
  return <Dialog open onOpenChange={(open) => { if (!open) requestClose(); }}>
    <DialogContent className="file-editor" showCloseButton={!busy}>
      <DialogTitle>{text ? "Edit text" : file.kind === "pdf" ? "Edit PDF pages" : "Edit image"}</DialogTitle>
      <DialogDescription>{file.name}</DialogDescription>
      {!info && !base && !error && <p role="status">Opening file…</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {discard ? <div>
        <p>Discard your unsaved edits?</p>
        <div className="dialog-actions"><Button variant="outline" onClick={() => setDiscard(false)}>Keep editing</Button>
          <Button variant="danger" onClick={close}>Discard edits</Button></div>
      </div> : <fieldset disabled={busy} className="editor-content">
        {info?.kind === "image" && <ImageEditor info={info} save={(edits) => void save(edits)} />}
        {info?.kind === "pdf" && <PdfPageEditor count={info.pages} url={fileUrl(file)} save={(edits) => void save(edits)} />}
        {base && <>
          <label className="dialog-field">Your text
            <textarea spellCheck={false} value={draft} onChange={(event) => setDraft(event.target.value)} />
          </label>
          {conflict && <>
            <p role="alert">The file changed on disk. Compare the versions and edit your draft before saving.</p>
            <label className="dialog-field">Current text on disk<textarea value={conflict.text} readOnly /></label>
          </>}
          <div className="dialog-actions">
            <Button variant="outline" onClick={downloadDraft}>Download draft</Button>
            {conflict && <Button variant="outline" onClick={() => {
              setBase(conflict); setDraft(conflict.text); setConflict(null); setError("");
            }}>Use disk version</Button>}
            <Button variant="default" disabled={!dirty} onClick={() => void save()}>
              {conflict ? "Save draft over shown version" : "Save changes"}
            </Button>
          </div>
        </>}
        {busy && <p role="status">Saving…</p>}
      </fieldset>}
    </DialogContent>
  </Dialog>;
}
