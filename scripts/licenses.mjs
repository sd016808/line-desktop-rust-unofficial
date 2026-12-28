// Writes the texts the installer carries, into src-tauri/legal/:
//   LICENSE.txt, DISCLAIMER.txt        this project's own
//   THIRD_PARTY_LICENSES.txt           the full licence of every package that is built in
//
//   node scripts/licenses.mjs
//
// A package without any licence text stops the build. licenses/ holds the texts that cannot be read
// from the packages themselves.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "src-tauri", "legal");
const FILE = /^(licen[sc]e|copying|notice|unlicense|copyright)/i;
const read = (path) => readFileSync(path, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
const extra = (name) => read(join(root, "licenses", name));

/** Licence text → the packages it belongs to. */
const texts = new Map();
const missing = [];
function add(owner, text) {
  const key = text.replace(/\s+/g, " ");
  if (!texts.has(key)) texts.set(key, { text, owners: [] });
  texts.get(key).owners.push(owner);
}
function addFolder(owner, folder, fallback) {
  const files = existsSync(folder)
    ? readdirSync(folder).filter((n) => FILE.test(n) && !n.endsWith(".spdx") && statSync(join(folder, n)).isFile())
    : [];
  if (files.length) for (const file of files) add(owner, read(join(folder, file)));
  else if (fallback) add(owner, extra(fallback));
  else missing.push(owner);
}

// ---------- the UI ----------
for (const name of ["@tauri-apps/api", "@tauri-apps/plugin-dialog", "@tauri-apps/plugin-notification", "@tauri-apps/plugin-opener", "qrcode", "dijkstrajs"]) {
  const folder = join(root, "node_modules", name);
  const { version } = JSON.parse(read(join(folder, "package.json")));
  addFolder(`${name} ${version} (npm)`, folder, name.startsWith("@tauri-apps/") ? "tauri.txt" : undefined);
}

// ---------- the main program ----------
const NO_FILE = {
  "alloc-stdlib": "alloc-stdlib.txt",
  selectors: "MPL-2.0.txt",
  "tauri-plugin": "tauri.txt",
  "webview2-com": "webview2-com.txt",
  "webview2-com-macros": "webview2-com.txt",
  "webview2-com-sys": "webview2-com.txt",
};
const cargo = spawnSync(
  "cargo",
  ["metadata", "--format-version", "1", "--filter-platform", "x86_64-pc-windows-msvc", "--manifest-path", join(root, "src-tauri", "Cargo.toml")],
  { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
);
if (cargo.status !== 0) throw new Error(cargo.stderr || "cargo metadata failed");
for (const p of JSON.parse(cargo.stdout).packages) {
  if (p.source) addFolder(`${p.name} ${p.version} (crate)`, dirname(p.manifest_path), NO_FILE[p.name]);
}

// ---------- the sidecar ----------
add("@evex/linejs (jsr)", extra("linejs.txt"));
add("libopus, inside opusscript", extra("opus.txt"));
const denoDir = process.env.DENO_DIR ?? join(process.env.LOCALAPPDATA ?? "", "deno");
const npm = join(denoDir, "npm", "registry.npmjs.org");
for (const id of Object.keys(JSON.parse(read(join(root, "sidecar", "deno.lock"))).npm ?? {})) {
  // "isomorphic-ws@4.0.1_ws@8.23.4" is version 4.0.1; @types packages and undici-types hold no code.
  const [, name, version] = /^(@?[^@]+)@([^_]+)/.exec(id);
  if (name.startsWith("@types/") || name === "undici-types") continue;
  addFolder(`${name} ${version} (npm)`, join(npm, name, version));
}
if (missing.length) throw new Error(`no licence text for: ${missing.join(", ")}`);

const rule = "=".repeat(80);
const parts = [...texts.values()].map(({ text, owners }) => `${rule}\n${owners.join("; ")}\n${"-".repeat(80)}\n${text}`);
const bom = "\uFEFF"; // Notepad and the installer read the Chinese right with it.
const crlf = (text) => bom + text.replace(/\n/g, "\r\n") + "\r\n";
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "LICENSE.txt"), crlf(read(join(root, "LICENSE"))));
// Shown by the installer, which does not know Markdown.
const plain = read(join(root, "DISCLAIMER.md"))
  .replace(/\*\*(.+?)\*\*/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/`/g, "").replace(/^#+ /gm, "").replace(/^---$/gm, rule);
writeFileSync(join(out, "DISCLAIMER.txt"), crlf(plain));
writeFileSync(
  join(out, "THIRD_PARTY_LICENSES.txt"),
  crlf(`Licences of the software built into this program.\n\n${parts.join("\n\n")}\n\n${rule}\n${extra("deno-runtime.txt")}`),
);
console.log(`licences: ${texts.size} texts -> ${out}`);
