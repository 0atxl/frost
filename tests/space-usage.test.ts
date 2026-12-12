import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileSystem } from "../server/filesystem.js";
import { SpaceUsageScan } from "../server/space-usage.js";

test("space usage attributes allocated blocks once across siblings and retains their drill-down totals", async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "frost-usage-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "files");
  await fs.mkdir(root);
  const files = new FileSystem(root, path.join(root, ".state"));
  await files.initialize();
  const a = path.join(root, "a"),
    b = path.join(root, "b");
  await fs.mkdir(a);
  await fs.mkdir(b);
  const original = path.join(a, "data");
  await fs.writeFile(original, Buffer.alloc(16384, 1));
  await fs.link(original, path.join(b, "alias"));
  const sparse = path.join(root, ".sparse");
  await fs.writeFile(sparse, "data");
  await fs.truncate(sparse, 128 * 1024 * 1024);
  const link = path.join(root, "link");
  await fs.symlink(files.dataDir, link);
  await fs.writeFile(path.join(files.dataDir, "private"), "excluded");

  const scan = new SpaceUsageScan(files, root);
  const read = (folder: string) =>
    scan.folder(folder, undefined, new AbortController().signal, () => {});
  const usage = await read(root);
  const allocated = async (file: string) => (await fs.lstat(file)).blocks * 512;
  assert.equal(usage.skipped, 0);
  const sizes = usage.items.map((entry) => entry.size);
  assert.deepEqual(
    sizes,
    [...sizes].sort((left, right) => right - left),
  );
  assert.deepEqual(usage.items.map((entry) => entry.name).sort(), [
    ".sparse",
    "a",
    "b",
    "link",
  ]);
  assert.equal(
    usage.size,
    (await allocated(original)) +
      (await allocated(sparse)) +
      (await allocated(link)),
  );
  assert.equal(
    usage.items.find((item) => item.name === ".sparse")?.size,
    await allocated(sparse),
  );
  for (const child of [a, b]) {
    const contents = await read(child);
    assert.equal(
      contents.size,
      usage.items.find((item) => item.name === path.basename(child))?.size,
    );
    assert.equal(contents.items[0].size, contents.size);
  }
  await assert.rejects(read(link), /Symbolic links/);
  await assert.rejects(read(files.dataDir), /internal files/);
  const canceled = new AbortController();
  const fresh = new SpaceUsageScan(files, root);
  await assert.rejects(
    fresh.folder(root, undefined, canceled.signal, () => canceled.abort()),
    { name: "AbortError" },
  );
});

test("the first walk finds nested files early, ranks by allocation and keeps bounded results", async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "frost-ranking-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "files");
  const branch = path.join(root, "project", "media");
  await fs.mkdir(branch, { recursive: true });
  const files = new FileSystem(root, path.join(temp, "state"));
  await files.initialize();
  const recording = path.join(branch, "session.mp4");
  await fs.writeFile(recording, Buffer.alloc(1024 * 128, 7));
  await fs.writeFile(path.join(branch, "notes.txt"), "hi");
  for (let i = 0; i < 505; i++)
    await fs.writeFile(path.join(branch, i + ".txt"), "");
  let early = false;
  const scan = new SpaceUsageScan(files, root);
  const signal = new AbortController().signal;
  const result = await scan.folder(
    root,
    undefined,
    signal,
    () => {},
    (snapshot) => {
      if (early) return;
      const partial = snapshot();
      early = !partial.items.length && !!partial.overview?.largest.length;
    },
  );
  assert.ok(early);
  const summary = result.overview!;
  assert.equal(summary.fileCount, 507);
  assert.equal(summary.largest.length, 500);
  assert.equal(summary.largest[0].path, recording);
  assert.equal(summary.counted, result.size);
  assert.deepEqual(result.leaders?.[0].breakdown, [
    { name: "media", size: result.size },
  ]);
  assert.ok(!("breakdown" in result.items[0]));
  assert.equal(summary.types.find((t) => t.kind === "text")?.count, 506);
  assert.equal(
    summary.types.find((t) => t.kind === "video")?.size,
    (await fs.stat(recording)).blocks * 512,
  );
  const first = await scan.folder(branch, undefined, signal, () => {});
  const { name, size } = first.items[0];
  const page = await scan.folder(
    branch,
    { name, size, direction: "after" },
    signal,
    () => {},
  );
  assert.equal(page.start, 1);
  assert.deepEqual(first.leaders, page.leaders);
  assert.equal(page.overview, undefined);
});
