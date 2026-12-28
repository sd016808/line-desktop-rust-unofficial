// Compiles the Deno sidecar (sidecar/src/main.ts) into the single executable Tauri bundles:
// src-tauri/binaries/line-sidecar-<target-triple>[.exe]
//
//   node scripts/build-sidecar.mjs           rebuild only when sidecar sources changed
//   node scripts/build-sidecar.mjs --force   always rebuild
//
// Set DENO to the deno executable if it is not on PATH.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sidecarDir = join(root, "sidecar");
const force = process.argv.includes("--force");

function findDeno() {
  if (process.env.DENO) return process.env.DENO;
  if (spawnSync("deno", ["--version"], { stdio: "ignore" }).status === 0) return "deno";
  // winget puts Deno here; terminals opened before the install don't have it on PATH yet.
  const winget = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Packages");
  if (winget && existsSync(winget)) {
    for (const dir of readdirSync(winget)) {
      const exe = join(winget, dir, "deno.exe");
      if (dir.startsWith("DenoLand.Deno") && existsSync(exe)) return exe;
    }
  }
  const home = process.env.USERPROFILE || process.env.HOME;
  const userInstall = home && join(home, ".deno", "bin", process.platform === "win32" ? "deno.exe" : "deno");
  if (userInstall && existsSync(userInstall)) return userInstall;
  throw new Error("找不到 Deno。請安裝 Deno（winget install DenoLand.Deno），或用 DENO 環境變數指定 deno 執行檔。");
}

function hostTriple() {
  const tuple = spawnSync("rustc", ["--print", "host-tuple"], { encoding: "utf8" });
  if (tuple.status === 0 && tuple.stdout.trim()) return tuple.stdout.trim();
  const verbose = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  const match = /^host:\s*(\S+)/m.exec(verbose.stdout ?? "");
  if (match) return match[1];
  throw new Error("無法取得 Rust 的 target triple，請確認 rustc 已安裝。");
}

function newestMtime(path) {
  const info = statSync(path);
  if (!info.isDirectory()) return info.mtimeMs;
  return Math.max(info.mtimeMs, ...readdirSync(path).map((name) => newestMtime(join(path, name))));
}

const triple = hostTriple();
const output = join(root, "src-tauri", "binaries", `line-sidecar-${triple}${triple.includes("windows") ? ".exe" : ""}`);
const inputs = ["src", "deno.json", "deno.lock"].map((name) => join(sidecarDir, name)).filter(existsSync);

if (!force && existsSync(output) && statSync(output).mtimeMs > Math.max(...inputs.map(newestMtime))) {
  console.log(`sidecar is up to date: ${output}`);
  process.exit(0);
}

mkdirSync(dirname(output), { recursive: true });
console.log(`compiling sidecar -> ${output}`);
const result = spawnSync(
  findDeno(),
  [
    "compile",
    "--quiet",
    "--no-prompt",
    "--allow-net",
    "--allow-env",
    "--allow-sys",
    "--allow-read",
    "--allow-write",
    "--config", join(sidecarDir, "deno.json"),
    "--output", output,
    join(sidecarDir, "src", "main.ts"),
  ],
  { stdio: "inherit" },
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
