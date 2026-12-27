import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rustDir = resolve(root, "rust-core");
const outDir = resolve(root, "public", "pkg");
const wasmSrc = resolve(rustDir, "target", "wasm32-unknown-unknown", "release", "screenshot_core.wasm");
const wasmDst = resolve(outDir, "screenshot_core.wasm");

execFileSync("cargo", ["build", "--release", "--target", "wasm32-unknown-unknown"], {
  cwd: rustDir,
  stdio: "inherit",
});

mkdirSync(outDir, { recursive: true });
copyFileSync(wasmSrc, wasmDst);
const bytes = statSync(wasmDst).size;
console.log(`Built Rust WASM core: ${wasmDst} (${(bytes / 1024).toFixed(1)} KB)`);
