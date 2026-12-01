import type { ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { ConversionTarget } from "../../shared/conversion";
import { Button } from "./ui/button";

export type DialogTarget = ConversionTarget | "page-images";
export const formatLabels: Record<DialogTarget, string> = {
  jpeg: "JPEG", png: "PNG", webp: "WebP", pdf: "PDF", docx: "Word (.docx)", clean: "Remove metadata",
  "page-images": "PDF pages as images",
  "word-pdf": "PDF",
};

export function FormatField<T extends DialogTarget>({ label, formats, value, change, disabled }: {
  label: string; formats: readonly T[]; value: T; change: (value: T) => void; disabled?: boolean;
}) {
  return <label className="dialog-field">{label}
    <select value={value} disabled={disabled} onChange={(event) => change(event.target.value as T)}>
      {formats.map((format) => <option key={format} value={format}>{formatLabels[format]}</option>)}
    </select>
  </label>;
}

export function movePage<T>(items: T[], index: number, step: number) {
  const next = [...items];
  [next[index], next[index + step]] = [next[index + step], next[index]];
  return next;
}

export function PageOrder<T>({ items, id, label, move, actions, disabled }: {
  items: T[]; id: (item: T) => string | number; label: (item: T) => string;
  move: (index: number, step: number) => void; actions?: (item: T) => ReactNode; disabled?: boolean;
}) {
  return <fieldset className="conversion-order" disabled={disabled}>
    <legend>Page order</legend>
    <ol>{items.map((item, index) => (
      <li key={id(item)}>
        <span>{index + 1}.</span><span className="page-filename" title={label(item)}>{label(item)}</span>
        {actions?.(item)}
        {items.length > 1 && <>
          <Button size="icon" aria-label={`Move ${label(item)} up`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp /></Button>
          <Button size="icon" aria-label={`Move ${label(item)} down`} disabled={index === items.length - 1} onClick={() => move(index, 1)}><ArrowDown /></Button>
        </>}
      </li>
    ))}</ol>
  </fieldset>;
}
