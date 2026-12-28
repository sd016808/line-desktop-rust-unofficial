// Builds the installer to give to others:
//
//   npm run release
//
// The compiler writes the paths of source files into the program, and those hold the Windows user
// name. Here they are replaced, and the result is searched to make sure. Deno does the same with the
// folder of its package cache, so the sidecar is built from a cache inside target/ instead.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
const env = {
  ...process.env,
  CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f"),
  DENO_DIR: join(root, "src-tauri", "target", "deno-cache"),
};
for (const command of ["npm run sidecar:build -- --force", "npm run tauri build -- --bundles nsis"]) {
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
