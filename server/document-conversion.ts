import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { FileError, errorMessage } from "./filesystem.js";
import type { ConversionResult } from "../shared/conversion.js";

const maxWordPdfBytes = 100 * 1024 * 1024;
const wordPdfHelper = fileURLToPath(new URL("./word_pdf.py", import.meta.url));

export function wordPdf(docx: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile("/usr/bin/python3", ["-I", wordPdfHelper, String(maxWordPdfBytes)], {
      encoding: "buffer", maxBuffer: maxWordPdfBytes,
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
        return reject(new FileError("The exported PDF exceeds 100 MiB."));
      reject(new FileError(stderr.toString("utf8").trim() || "Frost could not start the Word to PDF helper."));
    });
    child.stdin?.on("error", () => {}); // A missing converter can exit before reading the snapshot.
    child.stdin?.end(docx);
  });
}

// Feed Poppler the bytes Frost has opened. The converter never resolves a user path.
function extractText(pdf: Buffer) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile("/usr/bin/pdftotext", ["-enc", "UTF-8", "-eol", "unix", "-", "-"], {
      encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 60_000, killSignal: "SIGKILL",
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (error.code === "ENOENT")
        return reject(new FileError("PDF to Word requires Poppler's pdftotext. Install poppler on Arch or poppler-utils on Debian or Ubuntu."));
      if (error.killed || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
        return reject(new FileError("This PDF exceeds the text extraction size or time limit."));
      if (error.code === 3 || /password/i.test(stderr))
        return reject(new FileError("This PDF is protected. Open an unlocked copy to convert it."));
      reject(new FileError("Poppler could not read the text in this PDF."));
    });
    // A converter that exits early closes stdin before consuming the PDF.
    child.stdin?.on("error", () => {});
    child.stdin?.end(pdf);
  });
}

export async function editableWord(pdf: Buffer) {
  const text = await extractText(pdf);
  // Form feeds delimit PDF pages. Poppler emits one after the final page too.
  const pages = text.replace(/\f[ \t\r\n]*$/, "").split("\f", 2001);
  if (pages.length > 2000) throw new FileError("Choose a PDF with at most 2,000 pages.");
  const cleanPages = pages.map((page) => page.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "").trim());
  if (!cleanPages.some(Boolean))
    throw new FileError("No selectable text was found. Run OCR on scanned pages, then convert the searchable PDF.");
  const { Document, Packer, Paragraph } = await import("docx");
  const empty: number[] = [];
  let count = 0;
  const paragraphs = cleanPages.flatMap((page, index) => {
    if (!page) empty.push(index + 1);
    const blocks = page.split(/\n[ \t]*\n+/);
    count += blocks.length;
    if (count > 50_000) throw new FileError("This PDF exceeds the export limit of 50,000 paragraphs.");
    return blocks.map((block, part) => new Paragraph({
      text: block.replace(/[ \t]*\n[ \t]*/g, " "),
      pageBreakBefore: index > 0 && part === 0,
    }));
  });
  const data = await Packer.toBuffer(new Document({ sections: [{ children: paragraphs }] }));
  const warning = empty.length
    ? `No selectable text on PDF pages ${empty.join(", ")}. Scanned pages need OCR.`
    : undefined;
  return { data, warning };
}

export class PdfPageErrors extends Error {
  constructor(readonly failures: ConversionResult["errors"]) {
    super("Some images could not be added to the PDF.");
  }
}

export async function imagePdf(sources: string[], jpegFor: (source: string) => Promise<Buffer>) {
  const { default: pdfLib } = await import("pdf-lib");
  const pdf = await pdfLib.PDFDocument.create();
  const failures: ConversionResult["errors"] = [];
  let total = 0;
  for (const source of sources) {
    let jpeg: Buffer;
    try {
      jpeg = await jpegFor(source);
    } catch (error) {
      if (error instanceof FileError && error.status === 401) throw error;
      failures.push({ path: source, message: errorMessage(error) });
      continue;
    }
    if (failures.length) continue;
    total += jpeg.length;
    if (total > 100 * 1024 * 1024)
      throw new FileError("The images exceed 100 MiB after JPEG encoding. Choose fewer pages for this PDF.");
    const image = await pdf.embedJpg(new Uint8Array(jpeg));
    const scale = Math.min(0.75, 792 / Math.max(image.width, image.height));
    const { width, height } = image.scale(scale);
    pdf.addPage([width, height]).drawImage(image, { x: 0, y: 0, width, height });
  }
  if (failures.length) throw new PdfPageErrors(failures);
  return Buffer.from(await pdf.save());
}
