"""Collects the licences of the Deno runtime that `deno compile` puts inside the sidecar.

    python -I scripts/deno-licenses.py 2.9.9

Reads Deno's own Cargo.lock for that version, takes the licence files out of every crate it lists
(in memory; nothing is unpacked or run), and writes licenses/deno-runtime.txt. That covers more than
one platform needs. Run it again when Deno is upgraded, and commit the result.
"""

import io
import re
import sys
import tarfile
import tomllib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import Request, urlopen

NAMES = re.compile(r"^(licen[sc]e|copying|notice|unlicense|copyright|patents)", re.I)
CODE = re.compile(r"\.(rs|js|ts|py|h|c|cc|cpp|html|json|toml|gn|gni|sh|spdx|bat)$", re.I)
root = Path(__file__).resolve().parent.parent
version = sys.argv[1]


def get(url: str) -> bytes:
    for attempt in range(3):
        try:
            with urlopen(Request(url, headers={"User-Agent": "license-collector"}), timeout=60) as reply:
                return reply.read()
        except Exception:
            if attempt == 2:
                raise
    raise AssertionError


def crate(package: dict) -> tuple[str, str, list[tuple[str, str]]]:
    name, ver = package["name"], package["version"]
    data = get(f"https://static.crates.io/crates/{name}/{name}-{ver}.crate")
    declared, found = "?", []
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        for member in tar:
            if not member.isfile() or member.size > 400_000:
                continue
            path = member.name.split("/", 1)[-1]
            if path == "Cargo.toml":
                declared = tomllib.loads(tar.extractfile(member).read().decode("utf8")).get("package", {}).get("license") or "see file"
            # A crate with bundled C or C++ code (V8 above all) has more licences further down.
            elif NAMES.match(path.rsplit("/", 1)[-1]) and not CODE.search(path):
                found.append((path, tar.extractfile(member).read().decode("utf8", "replace")))
    return f"{name} {ver}", declared, found


lock = tomllib.loads(get(f"https://raw.githubusercontent.com/denoland/deno/v{version}/Cargo.lock").decode("utf8"))
packages = [p for p in lock["package"] if p.get("source", "").startswith("registry+")]
other = sorted(f"{p['name']} {p['version']}" for p in lock["package"] if p.get("source", "").startswith("git+"))
with ThreadPoolExecutor(8) as pool:
    crates = sorted(pool.map(crate, packages))

texts: dict[str, tuple[str, list[str]]] = {}


def add(owner: str, text: str) -> None:
    text = "\n".join(line.rstrip() for line in text.replace("\r\n", "\n").strip().splitlines())
    if text:
        texts.setdefault(re.sub(r"\s+", " ", text), (text, []))[1].append(owner)


add(f"Deno {version}", get(f"https://raw.githubusercontent.com/denoland/deno/v{version}/LICENSE.md").decode("utf8"))
# Not in the crates: V8 and the ICU data built into it, and a licence only named by a crate.
add("V8", get("https://raw.githubusercontent.com/v8/v8/main/LICENSE").decode("utf8"))
add("ICU, inside V8", get("https://raw.githubusercontent.com/unicode-org/icu/main/LICENSE").decode("utf8"))
add("BSL-1.0 (clipboard-win)", get("https://raw.githubusercontent.com/spdx/license-list-data/main/text/BSL-1.0.txt").decode("utf8"))
# This project is MIT: a crate that can only be had under the GPL could not go with it.
copyleft = [f"{label}: {declared}" for label, declared, _ in crates if "GPL" in declared and " OR " not in declared]
if copyleft:
    raise SystemExit(f"GPL only: {copyleft}")
missing = []
for label, declared, found in crates:
    if not found:
        missing.append(f"{label}: {declared}")
    for path, text in found:
        add(label if "/" not in path else f"{label} ({path})", text)

out = [
    f"Licences of the Deno {version} runtime inside the sidecar program.",
    "Taken from Deno's Cargo.lock: every crate it lists, for all platforms, so more than this program uses.",
    "",
    "Crates without a licence file of their own, with the licence they declare:",
    *[f"  {line}" for line in missing],
    *([f"  Built from git, see their repositories: {', '.join(other)}"] if other else []),
]
for text, owners in texts.values():
    out += ["", "=" * 80, "; ".join(owners), "-" * 80, text]
target = root / "licenses" / "deno-runtime.txt"
target.parent.mkdir(exist_ok=True)
target.write_text("\n".join(out) + "\n", encoding="utf8", newline="\n")
print(f"{len(crates)} crates, {len(texts)} texts, {len(missing)} without a file, {target.stat().st_size} bytes")
