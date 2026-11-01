// This module runs at build time only. Public downloads must work anonymously.
const repository = "0atxl/frost";
const github = `https://github.com/${repository}`;
const api = `https://api.github.com/repos/${repository}`;
const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const packageName = "@0atxl/frost";

export async function publicNpmPackage(request = fetch) {
  try {
    const response = await request(`https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const pkg = await response.json();
    if (pkg.name !== packageName || !stable.test(`v${pkg.version}`) || pkg.deprecated ||
        pkg.bin?.frost?.replace(/^\.\//, "") !== "bin/frost.js" ||
        !pkg.dist?.tarball || pkg.repository?.url !== `git+${github}.git`) return null;
    return { version: pkg.version, node: pkg.engines?.node };
  } catch {
    return null;
  }
}

export async function latestRelease(request = fetch) {
  const unavailable = (reason) => ({
    available: false, reason, version: null, releaseUrl: null,
    sourceUrl: github, assets: [], checksums: null,
  });
  const get = async (url, json = true) => {
    const response = await request(url, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "frost-landing-build" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
    return json ? response.json() : response.text();
  };
  try {
    const repo = await get(api);
    if (repo.private || repo.visibility !== "public") return unavailable("repository-private");
    const release = await get(`${api}/releases/latest`);
    if (release.draft || release.prerelease || !stable.test(release.tag_name)) {
      return unavailable("no-stable-release");
    }
    const version = release.tag_name.slice(1);
    const releaseUrl = `${github}/releases/tag/${release.tag_name}`;
    if (release.html_url !== releaseUrl) throw new Error("Unexpected release URL");
    const assets = release.assets.filter((asset) =>
      asset.state === "uploaded" && asset.size > 0 &&
      asset.browser_download_url === `${github}/releases/download/${release.tag_name}/${asset.name}`
    );
    const sums = assets.find((asset) => asset.name === "SHA256SUMS");
    if (!sums) return unavailable("no-downloadable-release");
    const hashes = new Map();
    for (const line of (await get(sums.browser_download_url, false)).trim().split("\n")) {
      const match = /^([a-f0-9]{64})  ([A-Za-z0-9._-]+)$/.exec(line);
      if (!match || hashes.has(match[2])) throw new Error("Invalid checksum manifest");
      hashes.set(match[2], match[1]);
    }
    const downloads = assets.filter((asset) =>
      [ `frost-${version}-linux-x64.tar.gz`, `frost-${version}-source.tar.gz` ].includes(asset.name) && hashes.has(asset.name)
    ).map((asset) => {
      const sha256 = hashes.get(asset.name);
      if (asset.digest && asset.digest !== `sha256:${sha256}`) throw new Error("Checksum mismatch");
      const binary = asset.name.endsWith("-linux-x64.tar.gz");
      return { name: asset.name, url: asset.browser_download_url, size: asset.size,
        platform: binary ? "linux-x64" : "source",
        baseline: binary ? "Ubuntu 22.04 x64 / glibc 2.35 or later / SSE4.2" : null, sha256 };
    });
    if (!downloads.some((asset) => asset.platform === "linux-x64")) return unavailable("no-downloadable-release");
    return { available: true, version, releaseUrl, sourceUrl: github,
      assets: downloads, checksums: { url: sums.browser_download_url, values: Object.fromEntries(hashes) } };
  } catch {
    // No response body, environment values, or credentials enter generated files/logs.
    return unavailable("github-unavailable");
  }
}

const escape = (value) => String(value).replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function releaseHtml(html, release, npmPackage = null) {
  const download = release.assets.find((asset) => asset.platform === "linux-x64");
  const npmInstall = npmPackage
    ? `<pre><code data-install-commands>npm install --global ${packageName}\nfrost</code></pre>` +
      `<p class="install-next">${npmPackage.node ? `Node.js ${escape(npmPackage.node)} · ` : ""}` +
      `<a href="https://www.npmjs.com/package/${packageName}">npm package v${escape(npmPackage.version)}</a></p>`
    : "";
  let archive = "";
  if (release.available && download) {
    archive = npmPackage
      ? `<p class="install-alternative"><a href="${escape(download.url)}">Download Linux x64 archive</a> · ` +
        `<a href="${escape(release.releaseUrl)}">v${escape(release.version)}</a></p>`
      : `<div class="install-download"><a class="button primary" href="${escape(download.url)}">Download Linux x64</a>` +
      `<a class="install-version" href="${escape(release.releaseUrl)}" aria-label="Release notes for Frost ${escape(release.version)}">v${escape(release.version)}</a></div>` +
      `<p class="install-platform">glibc 2.35+ · SSE4.2 · Node.js included</p>`;
  }
  const installation = npmInstall + archive ||
    '<p class="install-unavailable">No public binary download is available right now. See the guide for source installation.</p>';
  return html.replace(/<!-- release-download:start -->[\s\S]*?<!-- release-download:end -->/, () => installation);
}
