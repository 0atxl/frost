import { useEffect, useMemo, useRef, useState } from "react";
import { pdfImageFormats, pdfImageResolutions, type ConversionResult, type PdfImageFormat } from "../../shared/conversion";
import type { FileEntry } from "../../shared/types";
import { api } from "@/lib/api";
import { loadExportPdf, pageSelection, renderPagePng } from "@/lib/pdf-image-export";
import { FormatField } from "./conversion-controls";
import { Button } from "./ui/button";

export function PdfImageExport({ file, readOnly, running, setRunning, finish, close }: {
  file: FileEntry; readOnly: boolean; running: boolean; setRunning: (value: boolean) => void;
  finish: (result: ConversionResult, count: number) => void; close: () => void;
}) {
  const [pdf, setPdf] = useState<Awaited<ReturnType<typeof loadExportPdf>> | null>(null);
  const [error, setError] = useState("");
  const [range, setRange] = useState("");
  const [all, setAll] = useState(true);
  const [format, setFormat] = useState<PdfImageFormat>("png");
  const [dpi, setDpi] = useState(150);
  const [progress, setProgress] = useState("");
  const [stopping, setStopping] = useState(false);
  const stop = useRef(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    setPdf(null);
    setError("");
    loadExportPdf(file, controller.signal).then((loaded) => {
      if (!controller.signal.aborted) setPdf(loaded);
    }).catch((reason: Error) => {
      if (!controller.signal.aborted) setError(reason.message);
    });
    return () => { controller.abort(); request.current = null; };
  }, [file]);

  const total = pdf?.doc.numPages ?? 0;
  const selection = useMemo(() => pageSelection(total, all ? null : range), [total, all, range]);
  const images = selection.count === 1 ? "image" : "images";
  async function save() {
    const signal = request.current?.signal;
    if (!pdf || !signal || signal.aborted || readOnly || running || !selection.count) return;
    setRunning(true);
    const result: ConversionResult = { copies: [], errors: [] };
    let current = 0;
    let saving = false;
    try {
      for (const { first, last } of selection.spans) {
        for (let page = first; page <= last; page++) {
          if (stop.current) return;
          current = page;
          signal.throwIfAborted();
          setProgress(`Page ${page} · ${result.copies.length} of ${selection.count} saved`);
          // Each canvas is released after rendering. Also release shared
          // fonts and images periodically during long exports.
          if (result.copies.length && result.copies.length % 8 === 0) await pdf.doc.cleanup();
          const png = await renderPagePng(pdf.doc, page, dpi, signal);
          saving = true;
          const copy = await api.savePdfPageImage({ path: file.path, version: pdf.version, page, format, dpi }, png, signal);
          result.copies.push({ path: copy.path, sources: [file.path] });
          saving = false;
        }
      }
    } catch (reason) {
      const detail = (reason as Error).message;
      const message = saving
        ? `Could not confirm the save for page ${current}. ${detail} Check the folder before retrying.`
        : `Export stopped at page ${current}. ${detail}`;
      result.errors.push({ path: file.path, message });
    } finally {
      if (!signal.aborted) {
        setRunning(false);
        finish(result, selection.count);
      }
    }
  }

  return <>
    <label className="dialog-field">Pages
      <select disabled={running} value={all ? "all" : "range"} onChange={(event) => setAll(event.target.value === "all")}>
        <option value="all">{total ? `All pages (${total})` : "All pages"}</option><option value="range">Page range</option>
      </select>
    </label>
    {!all && <label className="dialog-field">Page numbers{total > 0 && ` (1–${total})`}
      <input value={range} disabled={running} placeholder="1,3-5" aria-invalid={!!pdf && !!selection.error}
        onChange={(event) => setRange(event.target.value)} />
    </label>}
    <div className="editor-fields">
      <FormatField label="Image format" formats={pdfImageFormats} value={format} change={setFormat} disabled={running} />
      <label className="dialog-field">Resolution
        <select value={dpi} disabled={running} onChange={(event) => setDpi(Number(event.target.value))}>
          {pdfImageResolutions.map((value) => <option value={value} key={value}>{value} DPI</option>)}
        </select>
      </label>
    </div>
    {readOnly && <p role="alert" className="form-error">This folder is read-only. Choose a PDF in a writable folder.</p>}
    {error && <p role="alert" className="form-error">{error}</p>}
    {pdf && selection.error && <p role="alert" className="form-error">{selection.error}</p>}
    <p role="status" className="conversion-note">{running ? progress : pdf
      ? `${selection.count} ${images} will be saved beside ${file.name}.`
      : error ? "" : "Reading the PDF page count…"}</p>
    <div className="dialog-actions">
      {running ? <Button variant="outline" disabled={stopping} onClick={() => { stop.current = true; setStopping(true); }}>
        {stopping ? "Stopping after this page…" : "Stop after this page"}
      </Button> : <>
        <Button variant="outline" onClick={close}>Cancel</Button>
        <Button variant="default" disabled={readOnly || !pdf || !selection.count} onClick={() => void save()}>Export {images}</Button>
      </>}
    </div>
  </>;
}
