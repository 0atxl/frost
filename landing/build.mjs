import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { latestRelease, publicNpmPackage, releaseHtml } from "./release-data.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
await rm(path.join(root, "dist"), { recursive: true, force: true });
await mkdir(path.join(root, "dist"), { recursive: true });
for (const entry of [
  "index.html",
  "styles.css",
  "demo.js",
  "page-vapour.js",
  "page-scene.js",
  "vapour.js",
  "vapour-shaders.js",
  "assets",
]) {
  await cp(path.join(root, entry), path.join(root, "dist", entry), {
    recursive: true,
  });
}
const [release, npmPackage] = await Promise.all([latestRelease(), publicNpmPackage()]);
await writeFile(path.join(root, "dist", "release.json"), JSON.stringify(release, null, 2) + "\n");
await writeFile(path.join(root, "dist", "index.html"),
  releaseHtml(await readFile(path.join(root, "index.html"), "utf8"), release, npmPackage));
console.log(release.available ? `Public download: Frost ${release.version}` : `Archive unavailable: ${release.reason}`);
console.log(npmPackage ? `Public npm package: @0atxl/frost@${npmPackage.version}` : "npm install option hidden.");
