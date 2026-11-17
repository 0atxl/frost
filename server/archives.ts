import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Writable } from "node:stream";
import { extractionStem } from "../shared/archives.js";
import { OperationCanceled, type ProgressListener } from "../shared/progress.js";
import type { OperationControl } from "./operation-control.js";
import { FileError, FileSystem } from "./filesystem.js";

export function runArchive(
  files: FileSystem,
  operation: "compress" | "extract",
  inputs: string[],
  report?: ProgressListener,
  control?: OperationControl,
) {
  return files.exclusive(async () => {
    report?.({ processedBytes: 0, totalBytes: null, phase: "preparing" });
    const sources: string[] = [];
    for (const input of inputs) {
      await control?.checkpoint();
      const source = await files.mutationPath(input);
      if (/^\/(?:dev|proc|sys)(?:\/|$)/.test(source))
        throw new FileError(
          "System interfaces cannot be used in archives.",
          403,
        );
      sources.push(source);
    }
    const parent = path.dirname(sources[0]);
    if (sources.some((source) => path.dirname(source) !== parent))
      throw new FileError("Select items from the same folder.");
    if (!(await files.writable(parent)))
      throw new FileError(
        "You do not have permission to write to this folder.",
        403,
      );

    const names = [...new Set(sources.map((source) => path.basename(source)))];
    const stem =
      operation === "extract"
        ? extractionStem(names[0])
        : names.length === 1
          ? names[0]
          : "Archive";
    if (!stem) throw new FileError("Choose a ZIP, TAR.GZ, or TGZ file.");

    const name = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        "/usr/bin/python3",
        ["-I", fileURLToPath(new URL("./archives.py", import.meta.url))],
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
            source: sources.length === 1 ? sources[0] : parent,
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
          else resolve(reply.name);
        } catch {
          reject(new FileError("The archive helper could not finish.", 500));
        }
      });
      child.stdin?.on("error", () => {});
      const reserved =
        path.dirname(files.dataDir) === parent
          ? path.basename(files.dataDir)
          : undefined;
      child.stdin.end(JSON.stringify({ operation, parent, names, stem, reserved, progress: !!report, controlled: !!control }));
    });
    return { name, path: path.join(parent, name) };
  }, control);
}
