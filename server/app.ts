import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import * as fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import { once } from "node:events";
import path from "node:path";
import os from "node:os";
import { timingSafeEqual } from "node:crypto";
import mime from "mime-types";
import { classify, FileSystem, FileError, errorMessage, fileETag } from "./filesystem.js";
import { AppLock } from "./auth.js";
import { Thumbnails } from "./thumbnails.js";
import { DesktopFiles, desktop } from "./desktop.js";
import { findFiles } from "./find.js";
import { listArchive, runArchive } from "./archives.js";
import { OperationJobs } from "./progress.js";
import type { OperationControl } from "./operation-control.js";
import type { ProgressListener } from "../shared/progress.js";
import { folderBranch } from "./folder-map.js";
import { SpaceUsage } from "./space-usage.js";
import { FolderWatches } from "./folder-watch.js";
import { deleteFiles } from "./deletion.js";
import { Collections } from "./collections.js";
import type { CollectionEvent, CollectionFilterEvent } from "../shared/collections.js";
import type { DeletionTarget, Session } from "../shared/types.js";
import { MAX_JSON_BODY_BYTES, MAX_OPERATION_PATHS, MAX_SCREENSHOT_BYTES } from "../shared/request-limits.js";
import { saveScreenshot } from "./transfer.js";
import { convertFiles, savePdfPageImage } from "./conversion.js";
import { isImageFormat, MAX_PDF_PAGE_BYTES, pdfImageResolutions, type PdfPageImageRequest } from "../shared/conversion.js";
import { copyEditorInfo, saveEditedCopy } from "./copy-editor.js";
import { editableText, MAX_TEXT_EDIT_BYTES } from "../shared/editing.js";

export interface AppOptions {
  root: string;
  dataDir: string;
  initialPath: string;
  distDir?: string;
  allowedPorts?: number[];
}
const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
};
async function body(req: IncomingMessage, limit = MAX_JSON_BODY_BYTES): Promise<Record<string, unknown>> {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    throw new FileError("Use application/json for file operations.", 415);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit)
      throw new FileError("Too many items in one request.", 413);
    chunks.push(Buffer.from(chunk));
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error();
    return parsed;
  } catch {
    throw new FileError("Invalid request.");
  }
}
const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const pngEnd = Buffer.from("0000000049454e44ae426082", "hex");

async function binaryBody(req: IncomingMessage, limit: number, tooLarge: FileError) {
  if (Number(req.headers["content-length"]) > limit)
    throw tooLarge;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw tooLarge;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function screenshotBody(req: IncomingMessage) {
  if (req.headers["content-type"] !== "image/png")
    throw new FileError("Paste a PNG image.", 415);
  const png = await binaryBody(req, MAX_SCREENSHOT_BYTES, new FileError("Screenshots must be 32 MiB or smaller.", 413));
  if (png.length <= 45 || !png.subarray(0, pngHeader.length).equals(pngHeader) ||
      !png.subarray(-pngEnd.length).equals(pngEnd))
    throw new FileError("The clipboard did not contain a valid PNG.");
  return png;
}

function string(value: unknown): string {
  if (typeof value !== "string")
    throw new FileError("Missing file path or name.");
  return value;
}
function pdfPageRequest(params: URLSearchParams, version: string | undefined): PdfPageImageRequest {
  const path = string(params.get("path"));
  const page = Number(params.get("page")), dpi = Number(params.get("dpi")), format = params.get("format");
  if (!version || classify(path, false).kind !== "pdf" || !Number.isSafeInteger(page) || page < 1)
    throw new FileError("Choose a PDF and a valid page number.");
  if ((format !== "png" && format !== "jpeg") || !pdfImageResolutions.some((value) => value === dpi))
    throw new FileError("Choose a supported image format and resolution.");
  return { path, page, dpi, format, version };
}
function paths(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > MAX_OPERATION_PATHS ||
    value.some((v) => typeof v !== "string")
  )
    throw new FileError("Select between 1 and 500 items.");
  return [...new Set(value)] as string[];
}
function selectionIds(value: unknown, inputs: string[], original: unknown) {
  if (!Array.isArray(value) || value.length !== inputs.length ||
      !Array.isArray(original) || original.length !== inputs.length || value.some(id => typeof id !== "string"))
    throw new FileError("Refresh Frost and select the files again.", 409);
  return new Map(inputs.map((source, index) => [source, value[index] as string]));
}
function deletionTargets(value: unknown): DeletionTarget[] {
  if (!Array.isArray(value) || !value.length || value.length > 500)
    throw new FileError("Select between 1 and 500 items.");
  const seen = new Set<string>();
  return value.map((target) => {
    const file = target?.path;
    const identity = target?.identity;
    if (typeof file !== "string" || typeof identity !== "string" ||
        !/^\d+:\d+:-?\d+$/.test(identity) || seen.has(file))
      throw new FileError("Invalid deletion selection.");
    seen.add(file);
    return { path: file, identity };
  });
}
function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function byteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || size === 0)
    throw new FileError("This byte range is unavailable.", 416);
  const start = match[1]
    ? Number(match[1])
    : Math.max(0, size - Number(match[2]));
  const end = match[1]
    ? match[2]
      ? Math.min(Number(match[2]), size - 1)
      : size - 1
    : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start >= size ||
    end < start
  )
    throw new FileError("This byte range is unavailable.", 416);
  return { start, end };
}

export async function createApp(options: AppOptions) {
  const files = new FileSystem(options.root, options.dataDir);
  await files.initialize();
  const thumbnails = new Thumbnails();
  const lock = new AppLock(files.dataDir, () => thumbnails.clear());
  await lock.initialize();
  const desktopFiles = new DesktopFiles(files);
  const operationJobs = new OperationJobs();
  const spaceUsage = new SpaceUsage(files, lock);
  const folderWatches = new FolderWatches(files, lock);
  const collections = new Collections(files);
  let searchJobs = 0;
  let listJobs = 0;
  let collectionJobs = 0;
  let screenshotJobs = 0;
  let conversionJobs = 0;
  async function conversionJob<T>(work: () => Promise<T>) {
    if (conversionJobs >= 4) throw new FileError("Other files are still processing. Try again shortly.", 429);
    conversionJobs++;
    try { return await work(); }
    finally { conversionJobs--; }
  }
  async function textEditor(input: string, authorize: () => void, changes?: { version: string; text: string }) {
    const source = await files.regularFile(input);
    if (source !== files.expand(input) || !editableText(classify(path.basename(source), false)))
      throw new FileError("Open a plain text or Markdown file directly to edit it.");
    if (!await files.writable(source) || !await files.writable(path.dirname(source)))
      throw new FileError("This file or its folder is read-only.", 403);
    authorize();
    return desktop("edit-text", { path: source, limit: MAX_TEXT_EDIT_BYTES, ...changes });
  }
  let archivePreviews = 0;
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    try {
      const host = req.headers.host || "";
      const hostMatch = /^(127\.0\.0\.1|localhost)(?::(\d+))?$/.exec(host);
      if (!hostMatch)
        throw new FileError("Frost only accepts local connections.", 403);
      const localPort = (server.address() as { port: number } | null)?.port;
      const allowedPorts = new Set([
        localPort,
        ...(options.allowedPorts || []),
      ]);
      if (!allowedPorts.has(Number(hostMatch[2] || 80)))
        throw new FileError("Unexpected local port.", 403);
      const origin = req.headers.origin;
      if (origin) {
        const parsed = new URL(origin);
        if (
          !["127.0.0.1", "localhost"].includes(parsed.hostname) ||
          parsed.protocol !== "http:" ||
          !allowedPorts.has(Number(parsed.port || 80))
        )
          throw new FileError(
            "Requests from other websites are not allowed.",
            403,
          );
      }
      if (req.headers["sec-fetch-site"] === "cross-site")
        throw new FileError(
          "Requests from other websites are not allowed.",
          403,
        );
      const url = new URL(req.url || "/", `http://${host}`);
      const cookie =
        req.headers.cookie
          ?.split(";")
          .map((part) => part.trim())
          .find((part) => part.startsWith("frost_session="))
          ?.slice(14) || "";
      if (url.pathname === "/api/auth/status" && req.method === "GET") {
        json(res, lock.status(cookie));
        return;
      }
      if (url.pathname === "/api/auth/unlock" && req.method === "POST") {
        const data = await body(req);
        const id = await lock.unlock(string(data.key), data.setup === true);
        res.setHeader(
          "Set-Cookie",
          `frost_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`,
        );
        json(res, lock.status(id));
        return;
      }
      const access = lock.get(cookie);
      const authorize = () => {
        if (!access || lock.get(cookie) !== access)
          throw new FileError("Frost is locked. Enter your access key.", 401);
      };
      if (url.pathname.startsWith("/api/")) {
        if (!access)
          throw new FileError("Frost is locked. Enter your access key.", 401);
        if (
          req.method !== "GET" &&
          req.method !== "HEAD" &&
          !equal(String(req.headers["x-frost-token"] || ""), access.token)
        )
          throw new FileError("Refresh before changing files.", 403);
      }
      if (url.pathname === "/api/session" && req.method === "GET") {
        const initialPath = await files
          .resolve(options.initialPath)
          .catch(() => files.root);
        const candidates = [
          ["Home", os.homedir()],
          ["Downloads", path.join(os.homedir(), "Downloads")],
          ["Documents", path.join(os.homedir(), "Documents")],
          ["Pictures", path.join(os.homedir(), "Pictures")],
          ["Projects", path.join(os.homedir(), "projects")],
        ];
        const places = [];
        for (const [name, candidate] of candidates) {
          try {
            const p = await files.resolve(candidate);
            if ((await fs.stat(p)).isDirectory())
              places.push({ name, path: p });
          } catch {
            /* Only show available places. */
          }
        }
        if (!places.some((place) => place.path === files.root))
          places.unshift({
            name: path.basename(files.root) || "Filesystem",
            path: files.root,
          });
        const session: Session = {
          token: access!.token,
          home: os.homedir(),
          root: files.root,
          initialPath,
          places,
        };
        json(res, session);
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        if (req.method === "GET" && url.pathname === "/api/devices") {
          json(res, await desktopFiles.devices());
          return;
        }
        const input = url.searchParams.get("path") || files.root;
        if (req.method === "GET" && url.pathname === "/api/folder-watch") {
          await folderWatches.stream(res, cookie, url.searchParams.get("id") || "", input);
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/find") {
          if (searchJobs >= 3)
            throw new FileError(
              "Another search is finishing. Try again in a moment.",
              429,
            );
          const mode = url.searchParams.get("mode");
          if (mode !== "names" && mode !== "contents")
            throw new FileError("Choose Names or Contents.");
          const controller = new AbortController();
          const stop = () => controller.abort();
          res.on("close", stop);
          lock.streams.set(stop, cookie);
          searchJobs++;
          try {
            const result = await findFiles(
              files,
              {
                path: input,
                query: url.searchParams.get("query") || "",
                mode,
                recursive: url.searchParams.get("recursive") === "1",
                hidden: url.searchParams.get("hidden") === "1",
              },
              controller.signal,
            );
            if (!lock.get(cookie)) throw new FileError("Frost is locked.", 401);
            if (!res.destroyed) json(res, result);
          } finally {
            searchJobs--;
            lock.streams.delete(stop);
            res.off("close", stop);
          }
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/applications") {
          const file = await files.regularFile(input);
          const applications = await desktop("applications", { path: file });
          if (!lock.get(cookie)) throw new FileError("Frost is locked.", 401);
          json(res, applications);
          return;
        }
        if (req.method === "GET" && ["/api/list", "/api/branch", "/api/entry"].includes(url.pathname)) {
          if (res.destroyed) return;
          if (listJobs >= 3)
            throw new FileError("Other folders are still loading. Try refreshing shortly.", 429);
          const controller = new AbortController();
          const stop = () => {
            if (controller.signal.aborted) return;
            controller.abort();
            res.off("close", stop);
            lock.streams.delete(stop);
            res.destroy();
          };
          res.once("close", stop);
          lock.streams.set(stop, cookie);
          listJobs++;
          try {
            const listing = url.pathname === "/api/branch"
              ? await folderBranch(files, input, url.searchParams, controller.signal)
              : url.pathname === "/api/entry"
                ? await files.entry(input, controller.signal)
                : await files.list(
              input,
              url.searchParams.get("hidden") === "1",
              controller.signal,
            );
            controller.signal.throwIfAborted();
            if (!lock.get(cookie)) throw new FileError("Frost is locked.", 401);
            if (!res.destroyed) json(res, listing);
          } finally {
            listJobs--;
            lock.streams.delete(stop);
            res.off("close", stop);
          }
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/text") {
          const text = await files.text(input);
          if (!lock.get(cookie)) throw new FileError("Frost is locked.", 401);
          json(res, text);
          return;
        }
        if (req.method === "GET" && (url.pathname === "/api/edit-copy" || url.pathname === "/api/edit-text")) {
          const info = await conversionJob(() => url.pathname === "/api/edit-copy"
            ? copyEditorInfo(files, input) : textEditor(input, authorize));
          authorize();
          json(res, info);
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/archive-preview") {
          if (res.destroyed) return;
          if (archivePreviews >= 3)
            throw new FileError("Other archive previews are still loading. Try again shortly.", 429);
          const controller = new AbortController();
          const stop = () => {
            controller.abort();
            if (!res.destroyed) res.destroy();
          };
          res.once("close", stop);
          lock.streams.set(stop, cookie);
          archivePreviews++;
          try {
            const listing = await listArchive(files, input, controller.signal);
            authorize();
            if (!res.destroyed) json(res, listing);
          } finally {
            archivePreviews--;
            lock.streams.delete(stop);
            res.off("close", stop);
          }
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/trash") {
          json(res, await desktopFiles.listTrash());
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/collections") {
          const id = url.searchParams.get("id");
          const filterId = url.searchParams.get("filter");
          if (id === null && filterId === null) {
            const catalog = await (url.searchParams.get("catalog") === "1" ? collections.listCatalog() : collections.list());
            authorize();
            json(res, catalog);
            return;
          }
          const filter = filterId === null ? undefined : await collections.filterDetail(filterId);
          const detail = id !== null && !filter ? await collections.detail(id) : undefined;
          authorize();
          if (res.destroyed) return;
          if (filter && collectionJobs >= 3)
            throw new FileError("Other collections are still loading. Try refreshing shortly.", 429);
          res.writeHead(200, {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-store, no-transform",
            "X-Accel-Buffering": "no",
          });
          if (detail) {
            res.write(JSON.stringify({ type: "detail", detail } satisfies CollectionEvent) + "\n");
            if (collectionJobs >= 3 || !detail.references.length) {
              res.end();
              return;
            }
          }
          const controller = new AbortController();
          const stop = () => {
            controller.abort();
            if (!res.destroyed) res.destroy();
          };
          res.once("close", stop);
          lock.streams.set(stop, cookie);
          collectionJobs++;
          try {
            const send = async (event: CollectionEvent | CollectionFilterEvent) => {
              authorize();
              if (!res.destroyed && !res.write(JSON.stringify(event) + "\n"))
                await once(res, "drain", { signal: controller.signal });
            };
            if (filter) await collections.loadFilter(filter, controller.signal, send);
            else if (detail) await collections.loadMetadata(detail, controller.signal, send);
            if (!res.destroyed) res.end();
          } finally {
            collectionJobs--;
            lock.streams.delete(stop);
            res.off("close", stop);
          }
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/thumbnail") {
          const file = await files.regularFile(input);
          const entry = await files.entry(file);
          if (entry.kind !== "image" || entry.extension === "svg")
            throw new FileError("No generated thumbnail for this file.", 415);
          try {
            if (!lock.get(cookie)) throw new FileError("Frost is locked.", 401);
            const bytes = await thumbnails.get(file);
            if (!lock.get(cookie)) throw new FileError("Frost is locked.", 401);
            res.writeHead(200, {
              "Content-Type": "image/webp",
              "Content-Length": bytes.length,
              "Cache-Control": "no-store",
            });
            res.end(bytes);
          } catch (error) {
            throw error instanceof FileError
              ? error
              : new FileError("This image could not be decoded.", 415);
          }
          return;
        }
        if (
          (req.method === "GET" || req.method === "HEAD") &&
          url.pathname === "/api/file"
        ) {
          const { file, handle, stat } = await files.openRegularFile(input);
          try {
            if (!lock.get(cookie)) throw new FileError("Frost is locked.", 401);
            const version = fileETag(stat);
            const expected = req.headers["if-match"];
            if (expected && expected !== "*" && !expected.split(",").some((tag) => tag.trim() === version))
              throw new FileError("The file changed. Reopen it to continue.", 412);
            res.setHeader("ETag", version);
            const size = Number(stat.size);
            const type = mime.lookup(file) || "application/octet-stream";
            const inline =
              /^(image\/|audio\/|video\/|application\/pdf$)/.test(type) &&
              url.searchParams.get("download") !== "1";
            const disposition = `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(file)).replace(/'/g, "%27")}`;
            res.setHeader(
              "Content-Type",
              inline ? type : "application/octet-stream",
            );
            res.setHeader("Content-Disposition", disposition);
            res.setHeader(
              "Content-Security-Policy",
              "sandbox; default-src 'none'; style-src 'unsafe-inline'",
            );
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Accept-Ranges", "bytes");
            let range;
            try {
              range = byteRange(req.headers.range, size);
            } catch (error) {
              res.setHeader("Content-Range", `bytes */${stat.size}`);
              throw error;
            }
            const start = range?.start ?? 0,
              end = range?.end ?? size - 1;
            if (range)
              res.setHeader(
                "Content-Range",
                `bytes ${start}-${end}/${stat.size}`,
              );
            res.setHeader(
              "Content-Length",
              range ? end - start + 1 : size,
            );
            res.statusCode = range ? 206 : 200;
            if (req.method === "HEAD" || size === 0) {
              await handle.close();
              res.end();
              return;
            }
            const stream = handle.createReadStream({
              start,
              end,
              autoClose: true,
            });
            const stop = () => {
              stream.destroy();
              res.destroy();
            };
            lock.streams.set(stop, cookie);
            stream.on("close", () => lock.streams.delete(stop));
            stream.on("error", () => res.destroy());
            res.on("close", () => stream.destroy());
            stream.pipe(res);
          } catch (error) {
            await handle.close();
            throw error;
          }
          return;
        }
        if (req.method === "POST") {
          const active = () => {
            authorize();
            if (res.destroyed) throw new FileError("The request closed.");
          };
          if (url.pathname === "/api/pdf-page-image") {
            if (req.headers["content-type"] !== "image/png") throw new FileError("Send a rendered PNG page.", 415);
            const page = pdfPageRequest(url.searchParams, req.headers["if-match"]);
            const copy = await conversionJob(async () => {
              const png = await binaryBody(req, MAX_PDF_PAGE_BYTES, new FileError("This page is too large. Choose a lower resolution.", 413));
              return savePdfPageImage(files, page, png, active);
            });
            active();
            json(res, copy, 201);
            return;
          }
          if (url.pathname === "/api/screenshot") {
            const parent = string(url.searchParams.get("parent"));
            if (screenshotJobs >= 4)
              throw new FileError("Other screenshots are still saving. Try again shortly.", 429);
            screenshotJobs++;
            try {
              const png = await screenshotBody(req);
              json(res, await saveScreenshot(files, parent, png, authorize), 201);
            } finally {
              screenshotJobs--;
            }
            return;
          }
          const data = await body(req, url.pathname === "/api/edit-text" ? MAX_TEXT_EDIT_BYTES * 6 + MAX_JSON_BODY_BYTES : MAX_JSON_BODY_BYTES);
          if (url.pathname === "/api/edit-text") {
            const input = string(data.path), version = string(data.version), text = string(data.text);
            if (!/^[0-9a-f]{64}$/.test(version) || Buffer.byteLength(text) > MAX_TEXT_EDIT_BYTES)
              throw new FileError("Save a loaded text file of 1 MiB or smaller.");
            const result = await files.exclusive(() => textEditor(input, authorize, { version, text }));
            authorize();
            json(res, result);
            return;
          }
          if (url.pathname === "/api/edit-copy") {
            const copy = await conversionJob(() => saveEditedCopy(files, string(data.path), string(data.version), data.edits, active));
            active();
            json(res, copy, 201);
            return;
          }
          if (url.pathname === "/api/convert") {
            const target = data.target;
            if (!isImageFormat(target) && target !== "clean" && target !== "pdf" && target !== "docx" && target !== "word-pdf")
              throw new FileError("Choose a supported conversion target.");
            const inputs = paths(data.paths);
            const result = await conversionJob(() => convertFiles(files, inputs, target, active));
            active();
            json(res, result);
            return;
          }
          if (url.pathname === "/api/collections") {
            switch (data.action) {
              case "create":
                json(res, await collections.create(string(data.name), authorize), 201);
                return;
              case "add": {
                const controller = new AbortController();
                const stop = () => controller.abort();
                res.once("close", stop);
                lock.streams.set(stop, cookie);
                try { json(res, await collections.add(string(data.id), paths(data.paths), active, controller.signal)); }
                finally { res.off("close", stop); lock.streams.delete(stop); }
                return;
              }
              case "remove":
                json(res, await collections.remove(string(data.id), string(data.path), authorize));
                return;
              case "delete":
                json(res, await collections.delete(string(data.id), authorize));
                return;
              case "create-filter":
              case "edit-filter":
                json(res, await collections.saveFilter(
                  data.action === "edit-filter" ? string(data.id) : undefined, data, authorize,
                ), data.action === "create-filter" ? 201 : 200);
                return;
              case "delete-filter":
                json(res, await collections.deleteFilter(string(data.id), authorize));
                return;
              case "add-label":
              case "remove-label":
                json(res, await collections.setLabel(
                  string(data.id), string(data.path), string(data.label), data.action === "add-label", authorize,
                ));
                return;
              default:
                throw new FileError("Choose a collection action.");
            }
          }
          if (url.pathname === "/api/space-usage") {
            await spaceUsage.stream(res, cookie, data);
            return;
          }
          if (url.pathname === "/api/auth/lock") {
            lock.lock();
            res.setHeader(
              "Set-Cookie",
              "frost_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
            );
            json(res, { ok: true });
            return;
          }
          if (url.pathname === "/api/auth/activity") {
            lock.touch(cookie);
            json(res, { ok: true });
            return;
          }
          if (url.pathname === "/api/auth/settings") {
            await lock.setIdle(Number(data.idleMinutes));
            json(res, lock.status(cookie));
            return;
          }
          if (url.pathname === "/api/auth/key") {
            await lock.changeKey(string(data.currentKey), string(data.newKey));
            res.setHeader(
              "Set-Cookie",
              "frost_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
            );
            json(res, { ok: true });
            return;
          }
          if (url.pathname === "/api/open") {
            const file = await files.regularFile(string(data.path));
            await desktop("open", {
              path: file,
              ...(data.application
                ? { application: string(data.application) }
                : {}),
            });
            json(res, { ok: true });
            return;
          }
          if (url.pathname === "/api/folders") {
            json(
              res,
              await files.mkdir(string(data.parent), string(data.name)),
              201,
            );
            return;
          }
          if (url.pathname === "/api/rename") {
            json(res, await files.rename(string(data.path), string(data.name), string(data.identity)));
            return;
          }
          if (url.pathname === "/api/operation-control") {
            const action = data.action;
            if (action !== "pause" && action !== "resume" && action !== "cancel")
              throw new FileError("Unknown operation control.");
            operationJobs.command(string(data.id), cookie, action);
            json(res, { ok: true });
            return;
          }
          if (url.pathname === "/api/transfer-conflict") {
            const choice = data.choice;
            if (choice !== "keep-both" && choice !== "skip" && choice !== "cancel")
              throw new FileError("Unknown conflict choice.");
            operationJobs.answer(string(data.id), cookie, string(data.conflict), {
              choice, applyToRemaining: data.applyToRemaining === true,
            });
            json(res, { ok: true });
            return;
          }
          if (url.pathname === "/api/compress") {
            const inputs = paths(data.paths);
            const operation = data.destination === undefined ? "compress" : {
              shelfDestination: string(data.destination),
              identities: selectionIds(data.identities, inputs, data.paths),
            };
            const compress = (report?: ProgressListener, control?: OperationControl) =>
              runArchive(files, operation, inputs, report, control);
            if (data.progress === true) {
              await operationJobs.stream(res, lock, cookie, compress);
              return;
            }
            json(res, await compress(), 201);
            return;
          }
          if (url.pathname === "/api/extract") {
            const inputs = [string(data.path)];
            if (data.progress === true) {
              await operationJobs.stream(res, lock, cookie, (report, control) =>
                runArchive(files, "extract", inputs, report, control),
              );
              return;
            }
            const folder = await runArchive(files, "extract", inputs);
            json(res, folder, 201);
            return;
          }
          if (url.pathname === "/api/transfer") {
            if (data.mode !== "copy" && data.mode !== "move")
              throw new FileError("Choose copy or move.");
            const inputs = paths(data.paths), destination = string(data.destination), mode = data.mode;
            if (mode === "move" && data.identities === undefined)
              throw new FileError("Refresh Frost and select the items again before moving them.", 409);
            let identities: Map<string, string> | undefined;
            if (data.identities !== undefined) {
              identities = selectionIds(data.identities, inputs, data.paths);
            }
            const interactive = data.progress === true && data.conflicts === true;
            const transfer = (report?: ProgressListener, control?: OperationControl) =>
              files.transfer(inputs, destination, mode, report, control, interactive, data.filesOnly === true, identities);
            if (data.progress === true) {
              await operationJobs.stream(res, lock, cookie, transfer, interactive);
            } else {
              json(res, await transfer());
            }
            return;
          }
          if (url.pathname === "/api/trash") {
            const targets = data.targets === undefined ? paths(data.paths) : deletionTargets(data.targets);
            json(res, await desktopFiles.trash(targets, authorize));
            return;
          }
          if (url.pathname === "/api/delete") {
            json(res, await deleteFiles(files, deletionTargets(data.targets), authorize));
            return;
          }
          if (url.pathname === "/api/restore") {
            json(res, await desktopFiles.restore(string(data.id)));
            return;
          }
          if (url.pathname === "/api/trash/delete") {
            json(res, await desktopFiles.deleteTrash(paths(data.ids)));
            return;
          }
        }
        throw new FileError("This action is not available.", 404);
      }
      if (req.method !== "GET" && req.method !== "HEAD")
        throw new FileError("Method not allowed.", 405);
      if (!options.distDir)
        throw new FileError("Open the frontend at http://127.0.0.1:4317.", 404);
      let relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      if (!relative || !path.extname(relative)) relative = "index.html";
      const asset = path.resolve(options.distDir, relative);
      if (!asset.startsWith(path.resolve(options.distDir) + path.sep))
        throw new FileError("Not found.", 404);
      const stat = await fs.stat(asset);
      if (!stat.isFile()) throw new FileError("Not found.", 404);
      res.setHeader(
        "Content-Type",
        mime.contentType(path.extname(asset)) || "application/octet-stream",
      );
      res.setHeader("Content-Length", stat.size);
      res.setHeader(
        "Cache-Control",
        relative.startsWith("assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache",
      );
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
      );
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      const stream = createReadStream(asset);
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      stream.pipe(res);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.removeHeader("Content-Length");
      const status =
        error instanceof FileError
          ? error.status
          : (error as NodeJS.ErrnoException).code === "ENOENT"
            ? 404
            : ["EPERM", "EACCES"].includes(
                  (error as NodeJS.ErrnoException).code || "",
                )
              ? 403
              : 500;
      json(res, { error: errorMessage(error) }, status);
    }
  });
  server.requestTimeout = 30_000;
  const lockTimer = setInterval(() => lock.prune(), 1000);
  lockTimer.unref();
  server.on("close", () => {
    clearInterval(lockTimer);
    folderWatches.close();
    lock.lock();
  });
  return {
    server,
    files,
    closeStreams: () => {
      folderWatches.close();
      lock.lock();
    },
  };
}
