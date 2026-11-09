#!/usr/bin/env bash
# What the desktop e2e runs (e2e-m5, e2e-m5.1) need before they build anything (docs/M5.1-PLAN.md §5
# U0, carry-over b): a checkout the e2e user can reach, the apt packages pinned in
# scripts/e2e/tools.json, and tauri-driver at its pinned version under the tool root .tools/,
# installed from crates.io with --locked when absent and its .crate file checked against the
# SHA-256 that tools.json records.
#
#   scripts/e2e/desktop-preflight.sh [--for e2e-m5|e2e-m5.1] [--check]
#
# --for names the run, so packages another run needs (`needed_by`) are not required; without it
# every package is. --check only reports: it installs nothing. Prints
#   OK preflight checkout=<dir> tauri-driver=<v> crate_sha256=ok tools=ok
# or `VERDICT: INCONCLUSIVE <reason>` and exits 2.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd -P)
user=alethio-e2e
run=
check=0
while [ $# -gt 0 ]; do
  case "$1" in
    --for) run=${2:?--for needs a run name}; shift 2 ;;
    --check) check=1; shift ;;
    *) echo "usage: scripts/e2e/desktop-preflight.sh [--for e2e-m5|e2e-m5.1] [--check]" >&2; exit 2 ;;
  esac
done
refuse() { echo "VERDICT: INCONCLUSIVE $*"; exit 2; }

[ "$(id -u)" = 0 ] || refuse "the desktop e2e runs need root (they install the .deb and run the app as $user)"
id "$user" > /dev/null 2>&1 || refuse "no user $user: useradd --create-home --shell /bin/bash $user"

# From / down, so the refusal names the first directory the e2e user cannot traverse.
d=
for part in $(echo "$root" | tr '/' ' '); do
  d=$d/$part
  if ! runuser -u "$user" -- test -x "$d"; then
    refuse "checkout not reachable by $user: $d is mode $(stat -c %a "$d"); clone outside it"
  fi
done

tools=$root/scripts/e2e/tools.json
missing=$(node -e '
  const t = require(process.argv[1]);
  const run = process.argv[2];
  const { spawnSync } = require("node:child_process");
  for (const p of t.apt) {
    if (run && p.needed_by && p.needed_by !== run) continue;
    const q = spawnSync("dpkg-query", ["-W", "-f=${Version}", p.package], { encoding: "utf8" });
    if (q.status !== 0 || q.stdout.trim() !== p.version) console.log(`${p.package}=${p.version}`);
  }' "$tools" "$run")
if [ -n "$missing" ]; then
  first=$(echo "$missing" | head -1)
  refuse "missing $first: apt-get install $(echo "$missing" | tr '\n' ' ' | sed 's/ $//')"
fi

version=$(node -e 'console.log(require(process.argv[1]).tools.find((t) => t.id === "tauri-driver").version)' "$tools")
want=$(node -e 'console.log(require(process.argv[1]).tools.find((t) => t.id === "tauri-driver").crate_sha256)' "$tools")
bin=$root/.tools/bin/tauri-driver
installed() { [ -x "$bin" ] && grep -q "\"tauri-driver $version " "$root/.tools/.crates.toml" 2> /dev/null; }
if ! installed; then
  [ "$check" = 0 ] || refuse "tauri-driver $version is not under .tools: run scripts/e2e/desktop-preflight.sh without --check"
  mkdir -p "$root/.tools"
  cargo install tauri-driver --version "=$version" --locked --root "$root/.tools" > "$root/.tools/tauri-driver-install.log" 2>&1 \
    || refuse "cargo install tauri-driver $version failed: see .tools/tauri-driver-install.log"
fi
crate=$(ls "${CARGO_HOME:-$HOME/.cargo}"/registry/cache/*/"tauri-driver-$version.crate" 2> /dev/null | head -1 || true)
if [ -z "$crate" ]; then
  mkdir -p "$root/.tools/cache"
  crate=$root/.tools/cache/tauri-driver-$version.crate
  curl -fsS -m 60 -o "$crate" "https://static.crates.io/crates/tauri-driver/tauri-driver-$version.crate" || refuse "could not fetch tauri-driver-$version.crate to check its SHA-256"
fi
got=$(sha256sum "$crate" | cut -d' ' -f1)
[ "$got" = "$want" ] || refuse "tauri-driver-$version.crate has SHA-256 $got, tools.json records $want"

echo "OK preflight checkout=$root tauri-driver=$version crate_sha256=ok tools=ok"
