import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { FileSystem } from "../server/filesystem.js";
import { folderBranch } from "../server/folder-map.js";
import { mapLayout } from "../src/lib/map-layout.js";

test("folder branches are lazy, bounded and never expand a directory link", async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "frost-map-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "files");
  const sub = path.join(root, "projects");
  await fs.mkdir(sub, { recursive: true });
  await fs.writeFile(path.join(sub, "deep.md"), "nested");
  await fs.writeFile(path.join(root, ".hidden"), "hidden");
  await fs.symlink(sub, path.join(root, "alias"));
  const files = new FileSystem(root, path.join(root, ".state"));
  await files.initialize();
  const controller = new AbortController();
  const read = (input: string, query = "") =>
    folderBranch(files, input, new URLSearchParams(query), controller.signal);
  const first = await read(root);
  assert.deepEqual(
    first.items.map((i) => i.name),
    ["projects", "alias"],
  );
  assert.ok(first.items[1].excluded);
  await assert.rejects(read(path.join(root, "alias")), /original/);
  const pinned = await read(root, "limit=1&pin=.hidden");
  assert.equal(pinned.items[0].name, ".hidden");
  assert.equal(pinned.more, true);
  const only = await read(sub, "limit=1&pin=deep.md");
  assert.equal(only.more, false);
  await assert.rejects(read(root, "limit=99999"));
  await assert.rejects(read(root, "pin=../outside"));
  const branch = await read(sub);
  const layout = mapLayout(
    { name: "Files", path: root, kind: "folder" },
    new Map([
      [root, { result: first, limit: 24 }],
      [sub, { result: branch, limit: 24 }],
    ]),
  );
  assert.equal(layout.points.length, 4);
  assert.equal(layout.points[2].parent?.item.path, sub);
  assert.ok(layout.points[3].y > layout.points[1].y);
  controller.abort();
  await assert.rejects(read(root), { name: "AbortError" });
});
