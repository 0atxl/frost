import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Writable } from "node:stream";
import { extractionStem, type ArchiveListing } from "../shared/archives.js";
import { OperationCanceled, type ProgressListener } from "../shared/progress.js";
import type { OperationControl } from "./operation-control.js";
import { deletionIdentity, errorMessage, FileError, FileSystem } from "./filesystem.js";

const workerPath = fileURLToPath(new URL("./archives.py", import.meta.url));
const systemPath = /^\/(?:dev|proc|sys)(?:\/|$)/;

export async function listArchive(files: FileSystem, input: string, signal: AbortSignal) {
  const name = path.basename(input);
  if (!extractionStem(name))
    throw new FileError("Choose a ZIP, TAR.GZ, or TGZ file.");
  signal.throwIfAborted();
  const file = await files.regularFile(input);
  signal.throwIfAborted();
  return new Promise<ArchiveListing>((resolve, reject) => {
    const child = spawn("/usr/bin/python3", ["-I", workerPath], { stdio: ["pipe", "pipe", "ignore"] });
    let output = "";
    let failure: Error | undefined;
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      child.kill("SIGKILL");
    };
    const abort = () => stop(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      stop(new FileError("The archive preview exceeded the 5-second reading limit.", 408));
    }, 5_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (failure) return;
      if (output.length + chunk.length > 1024 * 1024)
        stop(new FileError("The archive preview response was too large.", 500));
      else output += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      failure ??= new FileError(
        error.code === "ENOENT"
          ? "Archive previews require /usr/bin/python3."
          : "The archive preview helper could not start.",
        500,
      );
    });
    // Hold the concurrency slot until the process exits, including on abort.
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (failure) {
        reject(failure);
        return;
      }
      try {
        if (code !== 0) throw new Error();
        const reply = JSON.parse(output);
        if (reply.error) reject(new FileError(reply.error, reply.status));
        else resolve(reply.listing);
      } catch {
        reject(new FileError("The archive preview helper could not read this file.", 500));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({
      operation: "preview",
      parent: path.dirname(file),
      name: path.basename(file),
      zip: name.toLowerCase().endsWith(".zip"),
    }));
  });
}

export function runArchive(
  files: FileSystem,
  operation: "compress" | "extract" | { shelfDestination: string; identities: ReadonlyMap<string, string> },
  inputs: string[],
  report?: ProgressListener,
  control?: OperationControl,
) {
  return files.exclusive(async () => {
    report?.({ processedBytes: 0, totalBytes: null, phase: "preparing" });
    const shelf = typeof operation === "object";
    const selected = new Set<string>();
    const versions: Record<string, string> = {};
    for (const input of inputs) {
      await control?.checkpoint();
      try {
        // The shelf worker opens every path component without following links.
        const source = shelf ? files.expand(input) : await files.mutationPath(input);
        if (systemPath.test(source))
          throw new FileError("System interfaces cannot be used in archives.", 403);
        if (shelf) {
          const parent = path.dirname(source);
          if (await files.resolve(parent) !== parent)
            throw new FileError("The shelf folder changed. Remove this item and add it again.", 409);
          const stat = await lstat(source, { bigint: true });
          const expected = operation.identities.get(input);
          if (!expected || deletionIdentity(stat) !== expected || selected.has(source))
            throw new FileError("This shelf file changed. Remove it and add it again.", 409);
          versions[source] = `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
        }
        selected.add(source);
      } catch (error) {
        if (!shelf) throw error;
        throw new FileError(`${input}: ${errorMessage(error)}`, error instanceof FileError ? error.status : 400);
      }
    }
    const sources = [...selected];
    const parent = shelf ? await files.resolve(operation.shelfDestination) : path.dirname(sources[0]);
    if (shelf && systemPath.test(parent))
      throw new FileError("System interfaces cannot be used as archive destinations.", 403);
    if (!shelf && sources.some((source) => path.dirname(source) !== parent))
      throw new FileError("Select items from the same folder.");
    if (!(await files.writable(parent)))
      throw new FileError(
        "You do not have permission to write to this folder.",
        403,
      );

    const names = sources.map((source) => path.basename(source));
    const stem =
      operation === "extract"
        ? extractionStem(names[0])
        : names.length === 1
          ? names[0]
          : "Archive";
    if (!stem) throw new FileError("Choose a ZIP, TAR.GZ, or TGZ file.");

    const output = await new Promise<{ name: string; version: string }>((resolve, reject) => {
      const child = spawn(
        "/usr/bin/python3",
        ["-I", workerPath],
        { stdio: ["pipe", "pipe", "pipe", "pipe"] },
      );
      const commands = child.stdio[3] as Writable;
      commands.on("error", () => {}); // The worker may already have finished.
      if (control) {
        control.workerCommand = (action) => commands.write(
          action === "pause" ? "P" : action === "resume" ? "R" : "C",
        );
        if (control.state === "canceling") control.workerCommand("cancel");
        else if (control.state === "pausing") control.workerCommand("pause");
      }
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.length > 64 * 1024) child.kill();
      });
      // Progress has its own pipe, so long jobs never fill execFile's buffer.
      const updates = createInterface({ input: child.stderr });
      updates.on("line", (line) => {
        try {
          const progress = JSON.parse(line);
          if (progress.control === "paused") {
            control?.acknowledgePause();
            return;
          }
          report?.({
            ...progress,
            source: sources.length === 1 ? sources[0] : shelf ? undefined : parent,
            destination: progress.destination || parent,
          });
        } catch {
          // The helper's diagnostic output is not progress.
        }
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        reject(new FileError(
          error.code === "ENOENT"
            ? "Archive operations require /usr/bin/python3."
            : "The archive helper could not finish.",
          500,
        ));
      });
      child.on("close", (code) => {
        if (control) control.workerCommand = undefined;
        updates.close();
        try {
          if (code !== 0) throw new Error();
          const reply = JSON.parse(stdout);
          if (reply.canceled) reject(new OperationCanceled());
          else if (reply.error) reject(new FileError(reply.error, reply.status));
          else resolve(reply);
        } catch {
          reject(new FileError("The archive helper could not finish.", 500));
        }
      });
      child.stdin?.on("error", () => {});
      const reserved =
        path.dirname(files.dataDir) === parent
          ? path.basename(files.dataDir)
          : undefined;
      const selection = shelf ? { operation: "shelf-zip", sources, versions } : { operation, names };
      child.stdin.end(JSON.stringify({ ...selection, parent, dataDir: files.dataDir, stem, reserved, progress: !!report, controlled: !!control }));
    });
    const target = path.join(parent, output.name);
    const stat = await lstat(target, { bigint: true }).catch(() => undefined);
    if (!stat || `${stat.dev}:${stat.ino}:${stat.ctimeNs}` !== output.version)
      throw new FileError(`The published output changed before Frost could confirm it. Inspect ${target}.`);
    return { name: output.name, path: target, deletionIdentity: deletionIdentity(stat) };
  }, control);
}
