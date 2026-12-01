import { useEffect, useRef, useState } from "react";
import { imageFormats, isWordDocument, type ConversionRequest, type ConversionResult } from "../../shared/conversion";
import { MAX_JSON_BODY_BYTES, MAX_OPERATION_PATHS } from "../../shared/request-limits";
import type { FileEntry } from "../../shared/types";
import { api } from "@/lib/api";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { FormatField, formatLabels, movePage, PageOrder, type DialogTarget } from "./conversion-controls";
import { PdfImageExport } from "./pdf-image-export";
const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const conversionNotes: Partial<Record<DialogTarget, string>> = {
  clean: "Re-encode JPEG, PNG, or WebP copies in their original format. Each copy keeps the visible orientation and drops embedded metadata, including GPS.",
  "word-pdf": "Save a separate PDF beside each Word document. Requires LibreOffice Writer on this computer.",
  docx: "Export selectable text as editable Word paragraphs. Tables and columns may change reading order or lose their layout. Scanned pages need OCR. Requires local Poppler (pdftotext).",
  pdf: "Save one PDF with one image per page. Each page uses a JPEG on a white background. All pages must be readable to save the PDF.",
};

function selectionLimitError(data: ConversionRequest) {
  if (data.paths.length > MAX_OPERATION_PATHS)
    return `Select fewer files. You can convert up to ${MAX_OPERATION_PATHS} files at once.`;
  if (new TextEncoder().encode(JSON.stringify(data)).byteLength > MAX_JSON_BODY_BYTES)
    return `Select fewer files. Their paths make the request larger than ${MAX_JSON_BODY_BYTES / 1024} KiB.`;
  return "";
}

function CopyResults({ result, pageImages }: { result: ConversionResult; pageImages: boolean }) {
  const [offset, setOffset] = useState(0);
  const copies = pageImages ? result.copies.slice(offset, offset + 50) : result.copies;
  return (
    <div className="conversion-results">
      {result.errors.length > 0 && <section>
        <h3>{pageImages ? "Export stopped" : "Failed files"}</h3>
        <ul>{result.errors.map(({ path, message }) => (
          <li key={path}><strong title={path}>{basename(path)}</strong><p>{message}</p></li>
        ))}</ul>
      </section>}
      {result.copies.length > 0 && <section>
        <h3>{pageImages ? "Saved images" : "Saved copies"}</h3>
        <ul>{copies.map(({ path, sources, warning }) => (
          <li key={path}>
            <strong title={path}>{basename(path)}</strong>
            {!pageImages && <p>From {sources.map(basename).join(", ")}</p>}
            {warning && <p>{warning}</p>}
          </li>
        ))}</ul>
        {pageImages && result.copies.length > 50 && <div className="dialog-actions">
          <Button disabled={!offset} onClick={() => setOffset(offset - 50)}>Previous 50</Button>
          <Button disabled={offset + 50 >= result.copies.length} onClick={() => setOffset(offset + 50)}>Next 50</Button>
        </div>}
      </section>}
    </div>
  );
}

export function ConversionDialog({ files, clean, readOnly, refresh, close }: {
  files: FileEntry[];
  clean: boolean;
  readOnly: boolean;
  refresh: () => void;
  close: () => void;
}) {
  const images = files.filter((file) => file.kind === "image").length;
  const pdfs = files.filter((file) => file.kind === "pdf").length;
  const documents = files.filter(isWordDocument).length;
  const targets: DialogTarget[] = [];
  if (images) targets.push(...imageFormats);
  if (images === files.length) targets.push("pdf");
  if (pdfs) targets.push("docx");
  if (files.length === 1 && pdfs === 1) targets.push("page-images");
  if (documents) targets.push("word-pdf");
  const [target, setTarget] = useState<DialogTarget>(clean ? "clean" : targets[0]);
  const [requestedPages, setRequestedPages] = useState(0);
  const [order, setOrder] = useState(files);
  const [result, setResult] = useState<ConversionResult | null>(null);
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const data = target === "page-images" ? null : { paths: order.map((file) => file.path), target };
  const limitError = data ? selectionLimitError(data) : "";

  async function save() {
    if (!data || request.current || readOnly || limitError) return;
    const controller = new AbortController();
    request.current = controller;
    setRunning(true);
    setError("");
    try {
      const reply = await api.convert(data, controller.signal);
      if (!controller.signal.aborted) setResult(reply);
    } catch (reason) {
      if (!controller.signal.aborted) setError((reason as Error).message);
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setRunning(false);
        refresh();
      }
    }
  }
  const count = target === "word-pdf" ? documents : target === "docx" ? pdfs : images;
  const supported = target === "word-pdf" ? "have a .docx extension" : target === "docx" ? "have a PDF extension" : "have image extensions";
  const description = conversionNotes[target] ?? (`Re-encode each image as a ${formatLabels[target]} copy beside its source.` +
    (target === "jpeg" ? " Transparent areas become white." : ""));
  const copies = result?.copies.length ?? 0;
  const summary = target === "page-images"
    ? `Saved ${copies} of ${requestedPages} ${requestedPages === 1 ? "image" : "images"}.`
    : copies === 1 ? "Saved 1 copy." : `Saved ${copies} copies.`;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !running) close(); }}>
      <DialogContent className="conversion-dialog" showCloseButton={!running}>
        <DialogTitle>{clean ? "Remove metadata" : "Convert files"}</DialogTitle>
        <DialogDescription>
          {result ? summary + (clean && copies ? " Each copy was re-encoded." : "") :
            files.length === 1 ? files[0].name : `${files.length} files selected`}
        </DialogDescription>
        {!result && !clean && <FormatField label="Convert to" formats={targets} value={target} change={setTarget} disabled={running} />}
        {result ? <CopyResults result={result} pageImages={target === "page-images"} /> :
          target === "page-images" ? <PdfImageExport file={files[0]} readOnly={readOnly} running={running}
            setRunning={setRunning} close={close} finish={(reply, count) => {
              setRequestedPages(count);
              setResult(reply);
              refresh();
            }} /> : <>
          <p className="conversion-note">{description}</p>
          {count < files.length && (
            <p className="conversion-note">
              {count} of {files.length} selected files {supported}.
              {" "}Other file types will appear under Failed files.
            </p>
          )}
          {limitError && <p role="alert" className="form-error">{limitError}</p>}
          {target === "pdf" && !limitError && <PageOrder items={order} id={(file) => file.path} label={(file) => file.name}
            disabled={running} move={(index, step) => setOrder((old) => movePage(old, index, step))} />}
          {readOnly && <p role="alert" className="form-error">This folder is read-only. Choose files in a writable folder.</p>}
          {error && <p role="alert" className="form-error">{error}</p>}
        </>}
        {(result || target !== "page-images") && <div className="dialog-actions">
          {result ? <Button variant="default" onClick={close}>Done</Button> : <>
            <Button variant="outline" disabled={running} onClick={close}>Cancel</Button>
            <Button variant="default" disabled={readOnly || running || !!limitError} onClick={() => void save()}>
              {running ? "Saving…" : target === "word-pdf" && documents > 1 ? `Save ${documents} PDFs`
                : target === "pdf" || target === "word-pdf" ? "Save PDF" : files.length === 1 ? "Save copy" : "Save copies"}
            </Button>
          </>}
        </div>}
      </DialogContent>
    </Dialog>
  );
}
