import { lazy, Suspense, useLayoutEffect, useState } from "react";
import { Eye, RotateCw, Trash2 } from "lucide-react";
import type { PageEdit } from "../../shared/editing";
import { movePage, PageOrder } from "./conversion-controls";
import { Button } from "./ui/button";
const PdfPreview = lazy(() => import("./pdf-preview"));

export type PdfDraft = { kind: "pdf"; pages: PageEdit[]; view: number };

export function PdfPageEditor({ count, url, save, remember, initial }: {
  initial?: PdfDraft;
  remember: (draft: PdfDraft | null) => void;
  count: number;
  url: string;
  save: (pages: PageEdit[]) => void;
}) {
  const [pages, setPages] = useState<PageEdit[]>(() => initial?.pages ?? Array.from({ length: count }, (_, i) => ({ page: i + 1, rotation: 0 })));
  const [view, setView] = useState(initial?.view ?? 1);
  const dirty = pages.length !== count || pages.some((item, i) => item.page !== i + 1 || item.rotation !== 0);
  useLayoutEffect(() => remember(dirty ? { kind: "pdf", pages, view } : null), [remember, dirty, pages, view]);
  const current = pages.find((item) => item.page === view) ?? pages[0];
  return <>
    <p>The copy keeps the selected pages. Document bookmarks and interactive forms may be lost.</p>
    {current && <div className="edit-pdf-preview">
      <Suspense fallback={<p>Loading page…</p>}>
        <PdfPreview url={url} compact pageNumber={current.page} rotation={current.rotation} />
      </Suspense>
    </div>}
    <PageOrder items={pages} id={(item) => item.page} label={(item) => `Original page ${item.page}${item.rotation ? ` (+${item.rotation}°)` : ""}`}
      move={(index, step) => setPages((old) => movePage(old, index, step))} actions={(item) => <>
        <Button size="icon" aria-label={`Preview page ${item.page}`} aria-pressed={item === current} onClick={() => setView(item.page)}><Eye /></Button>
        <Button size="icon" aria-label={`Rotate page ${item.page} clockwise`} onClick={() => {
          setView(item.page);
          setPages((old) => old.map((page) => page === item ? { ...page, rotation: (page.rotation + 90) % 360 } : page));
        }}><RotateCw /></Button>
        <Button size="icon" aria-label={`Remove page ${item.page}`} disabled={pages.length === 1}
          onClick={() => setPages((old) => old.filter((page) => page !== item))}><Trash2 /></Button>
      </>} />
    <div className="dialog-actions"><Button variant="default" disabled={!pages.length} onClick={() => save(pages)}>Save PDF copy</Button></div>
  </>;
}
