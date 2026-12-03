import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { imageFormats } from "../../shared/conversion";
import type { CopyEditorInfo, Crop, ImageEdit } from "../../shared/editing";
import { FormatField } from "./conversion-controls";
import { Button } from "./ui/button";

export type ImageDraft = Pick<ImageEdit, "crop" | "rotation" | "format"> & { kind: "image"; widthInput: string };

export function ImageEditor({ info, save, remember, initial }: {
  initial?: ImageDraft;
  remember: (draft: ImageDraft | null) => void;
  info: Extract<CopyEditorInfo, { kind: "image" }>;
  save: (edit: ImageEdit) => void;
}) {
  const full = { left: 0, top: 0, width: info.width, height: info.height };
  const [crop, setCrop] = useState<Crop>(initial?.crop ?? full);
  const [rotation, setRotation] = useState(initial?.rotation ?? 0);
  const [widthInput, setWidth] = useState(initial?.widthInput ?? "");
  const [format, setFormat] = useState(initial?.format ?? info.format);
  const [ready, setReady] = useState(false);
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const sideways = rotation % 180 !== 0;
  const naturalWidth = sideways ? crop.height : crop.width;
  const naturalHeight = sideways ? crop.width : crop.height;
  const width = widthInput === "" ? naturalWidth : Number(widthInput);
  const height = Math.max(1, Math.round(width * naturalHeight / naturalWidth));
  const validCrop = Object.values(crop).every(Number.isSafeInteger) &&
    crop.left >= 0 && crop.top >= 0 && crop.width > 0 && crop.height > 0 &&
    crop.left + crop.width <= info.width && crop.top + crop.height <= info.height;
  const valid = validCrop && Number.isSafeInteger(width) && width > 0 && width * height <= 64_000_000 && Math.max(width, height) <= 65535;

  const dirty = crop.left !== 0 || crop.top !== 0 || crop.width !== info.width || crop.height !== info.height ||
    rotation !== 0 || widthInput !== "" || format !== info.format;
  useLayoutEffect(() => remember(dirty ? { kind: "image", crop, rotation, widthInput, format } : null),
    [remember, dirty, crop, rotation, widthInput, format]);

  function point(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(info.width, Math.round((event.clientX - rect.left) / rect.width * info.width))),
      y: Math.max(0, Math.min(info.height, Math.round((event.clientY - rect.top) / rect.height * info.height))),
    };
  }
  function dragCrop(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!start) return;
    const end = point(event);
    if (end.x === start.x || end.y === start.y) return;
    setCrop({ left: Math.min(start.x, end.x), top: Math.min(start.y, end.y),
      width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) });
  }
  useEffect(() => {
    const photo = image.current, output = canvas.current;
    if (!ready || !photo || !output || !valid) return;
    const scale = Math.min(1, 360 / width, 220 / height);
    output.width = Math.max(1, Math.round(width * scale));
    output.height = Math.max(1, Math.round(height * scale));
    const ctx = output.getContext("2d");
    if (!ctx) return;
    if (format === "jpeg") {
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, output.width, output.height);
    }
    ctx.translate(output.width / 2, output.height / 2);
    ctx.rotate(rotation * Math.PI / 180);
    const w = sideways ? output.height : output.width, h = sideways ? output.width : output.height;
    const xScale = photo.naturalWidth / info.width, yScale = photo.naturalHeight / info.height;
    ctx.drawImage(photo, crop.left * xScale, crop.top * yScale, crop.width * xScale, crop.height * yScale, -w / 2, -h / 2, w, h);
  }, [ready, valid, width, height, format, rotation, sideways, crop, info]);

  return <>
    <p>Drag across the image to crop, or enter the crop in pixels.</p>
    <div className="crop-source" onPointerDown={(event) => {
      if (event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = point(event);
    }} onPointerMove={dragCrop} onPointerUp={(event) => { dragCrop(event); drag.current = null; }}
      onLostPointerCapture={() => { drag.current = null; }}>
      <img ref={image} src={info.preview} alt="Source image for cropping" draggable={false} onLoad={() => setReady(true)} />
      {validCrop && <div className="crop-rectangle" style={{ left: crop.left / info.width * 100 + "%", top: crop.top / info.height * 100 + "%",
        width: crop.width / info.width * 100 + "%", height: crop.height / info.height * 100 + "%" }} />}
    </div>
    <div className="editor-fields">
      {(["left", "top", "width", "height"] as const).map((field) => <label key={field} className="dialog-field">
        Crop {field} (px)
        <input type="number" min={field === "left" || field === "top" ? 0 : 1} step={1} value={Number.isFinite(crop[field]) ? crop[field] : ""}
          onChange={(event) => setCrop({ ...crop, [field]: event.currentTarget.valueAsNumber })} />
      </label>)}
    </div>
    <Button size="sm" onClick={() => setCrop(full)}>Reset crop</Button>
    <div className="editor-fields">
      <label className="dialog-field">Rotate clockwise
        <select value={rotation} onChange={(event) => setRotation(Number(event.target.value))}>
          {[0, 90, 180, 270].map((angle) => <option key={angle} value={angle}>{angle}°</option>)}
        </select>
      </label>
      <label className="dialog-field">Output width (px)
        <input type="number" min="1" step="1" placeholder={String(naturalWidth)} value={widthInput} onChange={(event) => setWidth(event.target.value)} />
      </label>
      <FormatField label="Save as" formats={imageFormats} value={format} change={setFormat} />
    </div>
    {valid ? <figure className="edit-output">
      <canvas ref={canvas} aria-label="Edited image preview" />
      <figcaption>{width} × {height} pixels</figcaption>
    </figure> : <p role="alert">Choose a crop inside the source and a valid output size.</p>}
    <div className="dialog-actions"><Button variant="default" disabled={!valid} onClick={() => save({ crop, rotation, width, format })}>Save edited copy</Button></div>
  </>;
}
