import test from "node:test";
import assert from "node:assert/strict";
// Build-only module; the website needs no application dependencies.
// @ts-expect-error JavaScript build module has no TypeScript declarations.
import { latestRelease, publicNpmPackage, releaseHtml } from "../landing/release-data.mjs";

const base = "https://github.com/0atxl/frost";
const tag = "v0.1.0";
const downloadSlot = "<!-- release-download:start -->Unavailable<!-- release-download:end -->";
const hash = "a".repeat(64);
const asset = (name: string) => ({ name, state: "uploaded", size: 100,
  browser_download_url: `${base}/releases/download/${tag}/${name}`,
  digest: `sha256:${hash}` });
function fixture(overrides = {}, repository = { private: false, visibility: "public" }, checksum = `${hash}  frost-0.1.0-linux-x64.tar.gz\n`) {
  const release = { tag_name: tag, draft: false, prerelease: false,
    html_url: `${base}/releases/tag/${tag}`,
    assets: [asset("frost-0.1.0-linux-x64.tar.gz"), asset("SHA256SUMS")], ...overrides };
  return async (url: string, options: { headers: Record<string, string> }) => {
    assert(!("Authorization" in options.headers));
    if (url.endsWith("/releases/latest")) return new Response(JSON.stringify(release));
    if (url.endsWith("/SHA256SUMS")) return new Response(checksum);
    return new Response(JSON.stringify(repository));
  };
}
test("landing embeds anonymous stable assets with verified checksums and no credentials", async () => {
  const result = await latestRelease(fixture());
  assert.equal(result.available, true);
  assert.equal(result.version, "0.1.0");
  assert.equal(result.assets[0].sha256, hash);
  const html = releaseHtml(downloadSlot, result);
  assert(html.includes(`${base}/releases/download/${tag}/frost-0.1.0-linux-x64.tar.gz`));
  assert(html.includes("Download Linux x64"));
  assert(html.includes(`href="${base}/releases/tag/${tag}"`));
  assert(html.includes(">v0.1.0</a>"));
});
test("landing refuses drafts, prereleases, private repositories, incomplete assets and bad hashes", async () => {
  for (const request of [
    fixture({ draft: true }), fixture({ prerelease: true }), fixture({ tag_name: "v0.1.1-rc.1" }),
    fixture({}, { private: true, visibility: "private" }), fixture({ assets: [] }),
    fixture({}, undefined, "bad checksum"), fixture({}, undefined, `${"b".repeat(64)}  frost-0.1.0-linux-x64.tar.gz\n`),
    async () => new Response("not found", { status: 404 }),
    async () => { throw new Error("credential-must-not-appear"); },
  ]) {
    const result = await latestRelease(request);
    assert.equal(result.available, false);
    assert.deepEqual(result.assets, []);
    assert(!JSON.stringify(result).includes("credential-must-not-appear"));
    assert(releaseHtml(downloadSlot, result).includes("No public binary download"));
  }
});

test("Other Linux advertises the published npm CLI independently of the archive", async () => {
  const metadata = {
    name: "@0atxl/frost", version: "0.1.0", engines: { node: ">=22.13" },
    repository: { url: "git+https://github.com/0atxl/frost.git" },
    bin: { frost: "bin/frost.js" }, dist: { tarball: "https://registry.npmjs.org/@0atxl/frost/-/frost-0.1.0.tgz" },
  };
  const pkg = await publicNpmPackage(async () => Response.json(metadata));
  assert.equal(pkg?.version, "0.1.0");
  const archive = await latestRelease(fixture());
  const noArchive = await latestRelease(fixture({ assets: [] }));
  for (const release of [archive, noArchive]) {
    const html = releaseHtml(downloadSlot, release, pkg);
    assert(html.includes("npm install --global @0atxl/frost\nfrost"));
    assert.equal(html.includes("Download Linux x64"), release.available);
  }
  for (const response of [new Response(null, { status: 404 }), Response.json({ ...metadata, deprecated: "retired" })]) {
    const missing = await publicNpmPackage(async () => response);
    assert.equal(missing, null);
    const html = releaseHtml(downloadSlot, archive, missing);
    assert(!html.includes("npm install"));
    assert(html.includes("Download Linux x64"));
  }
});
