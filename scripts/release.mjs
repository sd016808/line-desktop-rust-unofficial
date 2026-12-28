// Builds the installer to give to others:
//
//   npm run release
//
// The compiler writes the paths of source files into the program, and those hold the Windows user
// name. Here they are replaced, and the result is searched to make sure. Deno does the same with the
// folder of its package cache, so the sidecar is built from a cache inside target/ instead.
//
// The installer is signed for the app's own updates, with the key in ~/.tauri (or the file named by
// TAURI_SIGNING_PRIVATE_KEY). Installed copies accept nothing signed with another key, so losing it
// means they can no longer be updated. The files to put on the GitHub release end up in
// src-tauri/target/publish/<version>/.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const home = homedir();
const cargoHome = process.env.CARGO_HOME ?? join(home, ".cargo");
const flags = [
  `--remap-path-prefix=${home}=/home`,
  `--remap-path-prefix=${root}=/app`,
  `--remap-path-prefix=${cargoHome}=/cargo`,
  "-Clink-arg=/PDBALTPATH:%_PDB%",
];
const key = process.env.TAURI_SIGNING_PRIVATE_KEY ?? join(home, ".tauri", "line-desktop-updater.key");
if (!existsSync(key)) {
  console.error(`no signing key at ${key}`);
  process.exit(1);
}
const env = {
  ...process.env,
  TAURI_SIGNING_PRIVATE_KEY: key,
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "",
  CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f"),
  DENO_DIR: join(root, "src-tauri", "target", "deno-cache"),
};
for (const command of ["npm run sidecar:build -- --force", "npm run tauri build -- --bundles nsis --config scripts/release.conf.json"]) {
  const { status } = spawnSync(command, { cwd: root, stdio: "inherit", shell: true, env });
  if (status !== 0) process.exit(status ?? 1);
}

const user = userInfo().username;
const names = [user, encodeURIComponent(user), home];
let bad = 0;
for (const file of ["line-desktop.exe", "line-sidecar.exe"]) {
  const bytes = readFileSync(join(root, "src-tauri", "target", "release", file));
  for (const name of names) {
    for (const encoding of ["utf8", "utf16le"]) {
      if (bytes.includes(Buffer.from(name, encoding))) {
        bad++;
        console.error(`${file} still holds the user name (${encoding})`);
      }
    }
  }
}
if (bad) process.exit(1);
console.log("no user name in the programs");

// ---------- what goes on the GitHub release ----------
const { productName, version } = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));
const repository = "https://github.com/sd016808/line-desktop-rust-unofficial";
const built = join(root, "src-tauri", "target", "release", "bundle", "nsis", `${productName}_${version}_x64-setup.exe`);
const name = `line-desktop-rust-unofficial_${version}_x64-setup.exe`;
const publish = join(root, "src-tauri", "target", "publish", version);
mkdirSync(publish, { recursive: true });
copyFileSync(built, join(publish, name));
const sum = createHash("sha256").update(readFileSync(built)).digest("hex");
writeFileSync(join(publish, "SHA256SUMS.txt"), `${sum}  ${name}\n`);
// Installed copies read this file to find out about the new version.
const latest = {
  version,
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": {
      signature: readFileSync(`${built}.sig`, "utf8").trim(),
      url: `${repository}/releases/download/v${version}/${name}`,
    },
  },
};
writeFileSync(join(publish, "latest.json"), JSON.stringify(latest, null, 2));
console.log(`to publish: ${publish}`);
