import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runArchive } from "../server/archives.js";
import { OperationControl } from "../server/operation-control.js";
import { OperationCanceled } from "../shared/progress.js";
import { FileSystem } from "../server/filesystem.js";

async function fixture(t: test.TestContext) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "frost-test-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "files"),
    data = path.join(temp, "state");
  await fs.mkdir(root);
  const files = new FileSystem(root, data);
  await files.initialize();
  return { temp, root, data, files };
}
test("rename and shelf ZIP reject a new occupant of the selected name", async (t) => {
  const { root, files } = await fixture(t);
  const source = path.join(root, "notes.txt");
  await fs.writeFile(source, "original");
  const identity = (await files.entry(source)).deletionIdentity!;
  await fs.rename(source, source + ".old");
  await fs.writeFile(source, "replacement");
  await assert.rejects(files.rename(source, "renamed.txt", identity), /changed/);
  const shelf = { shelfDestination: root, identities: new Map([[source, identity]]) };
  await assert.rejects(runArchive(files, shelf, [source]), /shelf file changed/);
  assert.deepEqual((await fs.readdir(root)).sort(), ["notes.txt", "notes.txt.old"]);
  assert.equal(await fs.readFile(source, "utf8"), "replacement");
  shelf.identities.set(source, (await files.entry(source)).deletionIdentity!);
  const archive = await runArchive(files, shelf, [source]);
  assert.ok((await fs.stat(archive.path)).size > 0);
});

test("listing includes metadata, counts hidden files, and handles Unicode names", async (t) => {
  const { root, files } = await fixture(t);
  await fs.writeFile(path.join(root, "notes-日本語.md"), "hello");
  await fs.writeFile(path.join(root, ".hidden"), "secret");
  await fs.mkdir(path.join(root, "photos"));
  const result = await files.list(root);
  assert.equal(result.parent, null);
  assert.equal(result.entries.length, 2);
  assert.equal(result.hiddenCount, 1);
  assert.equal(
    result.entries.find((f) => f.name === "notes-日本語.md")?.kind,
    "text",
  );
  assert.equal(result.entries.find((f) => f.name === "photos")?.kind, "folder");
  assert.equal((await files.list(root, true)).entries.length, 3);
});

test("cancel during a copy keeps completed files and removes the unfinished file", async (t) => {
  const { files, root } = await fixture(t);
  const first = path.join(root, "first"), second = path.join(root, "second");
  const dest = path.join(root, "destination");
  await fs.mkdir(dest);
  await fs.writeFile(first, "completed");
  await fs.writeFile(second, Buffer.alloc(1024 * 1024));
  const control = new OperationControl();
  const result = await files.transfer([first, second], dest, "copy", (progress) => {
    if (progress.source === second && progress.processedBytes > 256 * 1024) control.command("cancel");
  }, control);
  assert.equal(result.canceled, true);
  assert.deepEqual(result.completed, [first]);
  assert.deepEqual(await fs.readdir(dest), ["first"]);
  assert.equal((await fs.stat(second)).size, 1024 * 1024);
});

test("cancel between renames leaves the rest of the selection in place", async (t) => {
  const { files, root } = await fixture(t);
  const paths = ["one", "two", "three"].map((name) => path.join(root, name));
  const dest = path.join(root, "destination");
  await fs.mkdir(dest);
  for (const item of paths) await fs.writeFile(item, "data");
  const control = new OperationControl();
  const result = await files.transfer(paths, dest, "move", (progress) => {
    if (progress.completedItems === 1) control.command("cancel");
  }, control);
  assert.deepEqual(result.completed, paths.slice(0, 1));
  assert.equal(result.canceled, true);
  assert.deepEqual(await fs.readdir(dest), ["one"]);
  for (const item of paths.slice(1)) assert.equal(await fs.readFile(item, "utf8"), "data");
});

test("pause waits for resume and a canceled queued job never acquires the filesystem", async (t) => {
  const { files } = await fixture(t);
  const first = new OperationControl(), second = new OperationControl();
  first.command("pause");
  const stopped = first.checkpoint();
  assert.equal(first.state, "paused");
  const blocker = files.exclusive(() => stopped);
  let ran = false;
  const queued = files.exclusive(async () => { ran = true; }, second);
  second.command("cancel");
  await assert.rejects(queued, OperationCanceled);
  first.command("resume");
  await blocker;
  await files.exclusive(async () => {});
  assert.equal(ran, false);
});
test("paths and symlinks cannot escape the configured root", async (t) => {
  const { temp, root, files } = await fixture(t);
  const external = path.join(temp, "outside");
  await fs.mkdir(external);
  await fs.writeFile(path.join(external, "private.txt"), "private");
  await fs.symlink(external, path.join(root, "escape"));
  await assert.rejects(files.list(path.join(root, "..")), /outside/);
  await assert.rejects(
    files.text(path.join(root, "escape", "private.txt")),
    /outside/,
  );
  const link = (await files.list(root)).entries.find(
    (f) => f.name === "escape",
  );
  assert.equal(link?.accessible, false);
  const moved = await files.trash([path.join(root, "escape")]);
  assert.equal(moved.errors.length, 1);
  assert.equal(
    await fs.readFile(path.join(external, "private.txt"), "utf8"),
    "private",
  );
});
test("rename preserves a symlink and does not rename its target", async (t) => {
  const { root, files } = await fixture(t);
  await fs.writeFile(path.join(root, "target.txt"), "original");
  await fs.symlink(path.join(root, "target.txt"), path.join(root, "link.txt"));
  await files.rename(path.join(root, "link.txt"), "renamed-link.txt");
  assert.equal(
    (await fs.lstat(path.join(root, "renamed-link.txt"))).isSymbolicLink(),
    true,
  );
  assert.equal(
    await fs.readFile(path.join(root, "target.txt"), "utf8"),
    "original",
  );
});
test("new folders and rename reject collisions and invalid names", async (t) => {
  const { root, files } = await fixture(t);
  await files.mkdir(root, "drafts");
  await fs.writeFile(path.join(root, "a.txt"), "A");
  await fs.writeFile(path.join(root, "b.txt"), "B");
  await assert.rejects(files.mkdir(root, "drafts"), /already exists/);
  await assert.rejects(files.mkdir(root, "../outside"), /slashes/);
  await assert.rejects(
    files.rename(path.join(root, "a.txt"), "b.txt"),
    /already exists/,
  );
  assert.equal(await fs.readFile(path.join(root, "a.txt"), "utf8"), "A");
  assert.equal(await fs.readFile(path.join(root, "b.txt"), "utf8"), "B");
  await files.rename(path.join(root, "a.txt"), "new name.txt");
  assert.equal(await fs.readFile(path.join(root, "new name.txt"), "utf8"), "A");
});
test("copy and move retain contents, report collisions, and reject recursive copies", async (t) => {
  const { root, files } = await fixture(t);
  await fs.mkdir(path.join(root, "source"));
  await fs.mkdir(path.join(root, "destination"));
  await fs.mkdir(path.join(root, "third"));
  await fs.writeFile(path.join(root, "source", "readme.txt"), "keep me");
  const copied = await files.transfer(
    [path.join(root, "source")],
    path.join(root, "destination"),
    "copy",
  );
  assert.equal(copied.completed.length, 1);
  assert.equal(
    await fs.readFile(
      path.join(root, "destination", "source", "readme.txt"),
      "utf8",
    ),
    "keep me",
  );
  const collision = await files.transfer(
    [path.join(root, "source")],
    path.join(root, "destination"),
    "copy",
  );
  assert.equal(collision.errors.length, 1);
  const recursive = await files.transfer(
    [path.join(root, "source")],
    path.join(root, "source"),
    "copy",
  );
  assert.equal(recursive.errors.length, 1);
  const moved = await files.transfer(
    [path.join(root, "source")],
    path.join(root, "third"),
    "move",
  );
  assert.equal(moved.completed.length, 1);
  await assert.rejects(fs.stat(path.join(root, "source")));
  assert.equal(
    await fs.readFile(path.join(root, "third", "source", "readme.txt"), "utf8"),
    "keep me",
  );
});
test("trash survives restart, restores contents, and never replaces a new original", async (t) => {
  const { root, data, files } = await fixture(t);
  const original = path.join(root, "report.txt");
  await fs.writeFile(original, "first");
  const result = await files.trash([original]);
  assert.equal(result.completed.length, 1);
  await assert.rejects(fs.stat(original));
  const restarted = new FileSystem(root, data);
  await restarted.initialize();
  const items = await restarted.listTrash();
  assert.equal(items.length, 1);
  assert.equal(items[0].originalPath, original);
  await fs.writeFile(original, "new");
  await assert.rejects(restarted.restore(items[0].id), /already exists/);
  assert.equal(await fs.readFile(original, "utf8"), "new");
  assert.equal((await restarted.listTrash()).length, 1);
  await fs.rename(original, path.join(root, "new-report.txt"));
  await restarted.restore(items[0].id);
  assert.equal(await fs.readFile(original, "utf8"), "first");
  assert.equal((await restarted.listTrash()).length, 0);
});
test("text preview is bounded and refuses binary data", async (t) => {
  const { root, files } = await fixture(t);
  const large = path.join(root, "large.log"),
    binary = path.join(root, "data.bin");
  await fs.writeFile(large, "A".repeat(300 * 1024));
  await fs.writeFile(binary, Buffer.from([0, 1, 2, 3, 4, 200, 255]));
  const text = await files.text(large);
  assert.equal(text.text.length, 256 * 1024);
  assert.equal(text.truncated, true);
  assert.deepEqual(await files.text(binary), {
    text: "",
    truncated: false,
    binary: true,
  });
});
test("concurrent requests cannot overwrite an existing destination", async (t) => {
  const { root, files } = await fixture(t);
  const results = await Promise.allSettled([
    files.mkdir(root, "same"),
    files.mkdir(root, "same"),
  ]);
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  assert.equal(
    results.filter((result) => result.status === "rejected").length,
    1,
  );
});
test("internal storage cannot be browsed or moved through the file API", async (t) => {
  const { root } = await fixture(t);
  const files = new FileSystem(root, path.join(root, ".state"));
  await files.initialize();
  assert.equal(
    (await files.list(root, true)).entries.some(
      (file) => file.name === ".state",
    ),
    false,
  );
  await assert.rejects(files.list(path.join(root, ".state")), /internal/);
  await assert.rejects(
    files.rename(path.join(root, ".state"), "other"),
    /internal/,
  );
});

test("ZIP round trip preserves selected roots and chooses unused sibling names", async (t) => {
  const { root, files } = await fixture(t);
  const notes = path.join(root, "notes.txt");
  const photos = path.join(root, "photos");
  await fs.writeFile(notes, "keep");
  await fs.mkdir(path.join(photos, "empty"), { recursive: true });
  await fs.writeFile(path.join(photos, ".hidden"), "inside");
  await fs.writeFile(path.join(root, "Archive.zip"), "original ZIP");
  await fs.mkdir(path.join(root, "Archive (2)"));

  const single = await runArchive(files, "compress", [notes]);
  assert.equal(single.name, "notes.txt.zip");
  const zip = await runArchive(files, "compress", [photos, notes]);
  assert.equal(zip.name, "Archive (2).zip");
  const folder = await runArchive(files, "extract", [zip.path]);
  assert.equal(folder.name, "Archive (2) (2)");
  assert.deepEqual(
    (await fs.readdir(path.join(folder.path, "photos"))).sort(),
    [".hidden", "empty"],
  );
  assert.equal(
    await fs.readFile(path.join(folder.path, "notes.txt"), "utf8"),
    "keep",
  );
  assert.equal(
    await fs.readFile(path.join(root, "Archive.zip"), "utf8"),
    "original ZIP",
  );
});

test("extracts nested files from a gzip TAR with relative paths", async (t) => {
  const { root, files } = await fixture(t);
  const source = path.join(root, "notes.txt");
  await fs.writeFile(source, "A".repeat(300_001));
  await promisify(execFile)("/usr/bin/python3", ["-I", "-c", `
import tarfile
with tarfile.open("photos.tar.gz", "w:gz") as archive:
    archive.add("notes.txt", arcname="./nested/notes.txt")
    archive.addfile(tarfile.TarInfo("empty"))
`], { cwd: root });
  const folder = await runArchive(files, "extract", [path.join(root, "photos.tar.gz")]);
  assert.equal(folder.name, "photos");
  assert.deepEqual(
    await fs.readFile(path.join(folder.path, "nested", "notes.txt")),
    await fs.readFile(source),
  );
  assert.equal((await fs.stat(path.join(folder.path, "empty"))).size, 0);
});

test("rejected archive entries roll back only the new output", async (t) => {
  const { root, files } = await fixture(t);
  await promisify(execFile)("/usr/bin/python3", ["-I", "-c", `
import tarfile, zipfile
with zipfile.ZipFile("bad.zip", "w") as archive:
    archive.writestr("nested/first", "partial")
    archive.writestr("../escaped", "outside")
with tarfile.open("bad.tgz", "w:gz") as archive:
    archive.addfile(tarfile.TarInfo("./first"))
    link = tarfile.TarInfo("link")
    link.type = tarfile.LNKTYPE
    link.linkname = "first"
    archive.addfile(link)
`], { cwd: root });
  await fs.mkdir(path.join(root, "bad"));
  await fs.writeFile(path.join(root, "bad", "keep"), "original");
  for (const [name, error] of [
    ["bad.zip", /unsafe archive path/i],
    ["bad.tgz", /links and special files/i],
  ] as const) {
    await assert.rejects(runArchive(files, "extract", [path.join(root, name)]), error);
    assert.deepEqual((await fs.readdir(root)).sort(), ["bad", "bad.tgz", "bad.zip"]);
    assert.equal(await fs.readFile(path.join(root, "bad", "keep"), "utf8"), "original");
  }
  await fs.symlink("../bad.zip", path.join(root, "bad", "link"));
  await assert.rejects(runArchive(files, "compress", [path.join(root, "bad")]), /links/i);
  assert.deepEqual((await fs.readdir(root)).sort(), ["bad", "bad.tgz", "bad.zip"]);
});
