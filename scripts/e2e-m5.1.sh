#!/usr/bin/env bash
# M5.1 acceptance (docs/M5.1-PLAN.md §6). Builds the .deb from this tree, installs it with apt, and
# runs scripts/e2e/m51.mjs: the app launched by tauri-driver as alethio-e2e under Xvfb inside
# dbus-run-session with gnome-keyring unlocked, workerd and the node from the installed resources,
# real harness processes on deepseek-flash, a phone Chromium on the LAN. Every check reads an
# independent source (SQLite, /proc, WebDriver, secret-tool, gdbus, find), never the product's own
# word. Ends with `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>` and exits 0 only on PASS.
#
#   scripts/e2e-m5.1.sh [--only i,b,p,s,a,v,w,q,r,z] [--keep] [--no-build]
#
# Base port E2E_M51_PORT (default 8880: +1 tauri-driver, +2 the proxy trap, +3 the hijack listener;
# display :88). A second concurrent run exits on .e2e/m51.lock.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
port=${E2E_M51_PORT:-8880}
only=
keep=0
build=1
while [ $# -gt 0 ]; do
  case "$1" in
    --only) only=$2; shift 2 ;;
    --keep) keep=1; shift ;;
    --no-build) build=0; shift ;;
    *) echo "usage: scripts/e2e-m5.1.sh [--only list] [--keep] [--no-build]" >&2; exit 2 ;;
  esac
done
mkdir -p .e2e
exec 9>.e2e/m51.lock
flock -n 9 || { echo "VERDICT: FAIL another e2e-m5.1 run holds .e2e/m51.lock"; exit 1; }
id alethio-e2e >/dev/null 2>&1 || useradd --create-home --shell /bin/bash alethio-e2e
scripts/e2e/desktop-preflight.sh --for e2e-m5.1 || exit 2

deb_dir=target/release/bundle/deb
if [ "$build" = 1 ] || ! ls $deb_dir/*.deb >/dev/null 2>&1; then
  node scripts/check-disk.mjs --need-gb 5
  pnpm install --frozen-lockfile --silent
  pnpm -r --silent build
  cargo build --release --locked -q -p alethio-node
  find "$deb_dir" -mindepth 1 -maxdepth 1 -type d -exec rm -r {} + 2>/dev/null || true
  rm -f "$deb_dir"/*.deb 2>/dev/null || true
  node apps/desktop/build.mjs --bundle deb
  node scripts/check-bundle.mjs apps/desktop/src-tauri/target-stage/resources --platform linux-x64
  find "$deb_dir" -mindepth 1 -maxdepth 1 -type d -exec rm -r {} + 2>/dev/null || true
fi
deb=$(ls "$root"/$deb_dir/*.deb)

find .e2e -maxdepth 1 -name 'm51-*' -type d -exec rm -rf {} +
run="$root/.e2e/m51-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$run"
pkg=$(dpkg-deb -f "$deb" Package)
cleanup() {
  DEBIAN_FRONTEND=noninteractive apt-get remove -y "$pkg" >/dev/null 2>&1 && echo "OBSERVE z.removed: true" || echo "OBSERVE z.removed: false"
  pkill -KILL -f "Xvfb :88" 2>/dev/null || true
  pkill -KILL -u alethio-e2e 2>/dev/null || true
  [ "$keep" = 1 ] || find "$run" -mindepth 1 -maxdepth 1 \( -name home -o -name n2 \) -exec rm -rf {} +
}
trap cleanup EXIT
DEBIAN_FRONTEND=noninteractive apt-get install -y "$deb" >"$run/apt.log" 2>&1
set +e
node scripts/e2e/m51.mjs --run "$run" --deb "$deb" --port "$port" ${only:+--only "$only"} 2>&1 | tee "$run/e2e.log"
status=${PIPESTATUS[0]}
exit "$status"
