import * as fs from "node:fs/promises";
import type { CollectionMetadata } from "../shared/collections.js";
import { FileSystem } from "./filesystem.js";

const files = new FileSystem(process.argv[2], process.argv[3]);

async function metadata(source: string): Promise<CollectionMetadata> {
  try {
    const resolved = await files.regularFile(source);
    await fs.access(resolved, fs.constants.R_OK);
    const file = await files.entry(source);
    if (!file.accessible || file.kind === "folder") return { status: "inaccessible" };
    file.writable = false;
    delete file.deletionIdentity;
    return { status: "available", file };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { status: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "inaccessible" };
  }
}

process.on("message", async (source) => {
  if (typeof source !== "string") return;
  const result = await metadata(source);
  if (process.connected) process.send?.(result);
});
