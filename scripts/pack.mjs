import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = resolve(root, "dist");
const manifestPath = resolve(distDir, "manifest.json");

if (!existsSync(manifestPath)) {
  console.error("dist/manifest.json not found. Run `npm run build` first.");
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
const zipName = `lukit-plugin-${manifest.id}-v${manifest.version}.zip`;
const zipPath = resolve(root, zipName);
if (existsSync(zipPath)) rmSync(zipPath);

if (process.platform === "win32") {
  execFileSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `Compress-Archive -Path '${distDir}\\*' -DestinationPath '${zipPath}' -Force`,
    ],
    { stdio: "inherit" }
  );
} else {
  execFileSync(
    "python3",
    [
      "-c",
      `import os, zipfile
dist, out = ${JSON.stringify(distDir)}, ${JSON.stringify(zipPath)}
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for r, _, files in os.walk(dist):
        for fn in sorted(files):
            fp = os.path.join(r, fn)
            zf.write(fp, os.path.relpath(fp, dist))`,
    ],
    { stdio: "inherit" }
  );
}

const sizeKb = (statSync(zipPath).size / 1024).toFixed(1);
console.log(`Packed ${zipName} (${sizeKb} KB)`);
