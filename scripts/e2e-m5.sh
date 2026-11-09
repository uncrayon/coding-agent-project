#!/usr/bin/env bash
# M5 acceptance (docs/M5-PLAN.md §6). Builds the .deb from this tree, installs it with apt, and runs
# scripts/e2e/m5.mjs: the app launched by tauri-driver as alethio-e2e under Xvfb, workerd and the
# node from the installed resources, real harness processes on deepseek-flash, a phone Chromium on
# the LAN address.
#
#   scripts/e2e-m5.sh [--only i,f,k,p,v,s,h,c,r,q,w,z] [--keep] [--no-build]
#
# The base port is E2E_M5_PORT (default 8860; +1 tauri-driver, +2 WebKitWebDriver; display :86).
# A second concurrent run exits at once on .e2e/m5.lock; older .e2e/m5-* run dirs are deleted.
# Ends with `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>` and exits 0 only on PASS.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
port=${E2E_M5_PORT:-8860}
only=
keep=0
build=1
while [ $# -gt 0 ]; do
  case "$1" in
    --only) only=$2; shift 2 ;;
    --keep) keep=1; shift ;;
    --no-build) build=0; shift ;;
    *) echo "usage: scripts/e2e-m5.sh [--only list] [--keep] [--no-build]" >&2; exit 2 ;;
  esac
done
mkdir -p .e2e
exec 9>.e2e/m5.lock
flock -n 9 || { echo "VERDICT: FAIL another e2e-m5 run holds .e2e/m5.lock"; exit 1; }
id alethio-e2e >/dev/null 2>&1 || useradd --create-home --shell /bin/bash alethio-e2e
scripts/e2e/desktop-preflight.sh --for e2e-m5 || exit 2
deb_dir=target/release/bundle/deb
if [ "$build" = 1 ] || ! ls $deb_dir/*.deb >/dev/null 2>&1; then
  node scripts/check-disk.mjs --need-gb 5
  pnpm install --frozen-lockfile --silent
  pnpm -r --silent build
  cargo build --release --locked -q -p alethio-node
  rm -rf "$deb_dir"
  node apps/desktop/build.mjs --bundle deb
  node scripts/check-bundle.mjs apps/desktop/src-tauri/target-stage/resources --platform linux-x64
  rm -rf "${deb_dir:?}"/*/
fi
deb=$(ls "$root"/$deb_dir/*.deb)
find .e2e -maxdepth 1 -name 'm5-*' -type d -exec rm -rf {} +
run="$root/.e2e/m5-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$run"
cleanup() {
  DEBIAN_FRONTEND=noninteractive apt-get remove -y "$(dpkg-deb -f "$deb" Package)" >/dev/null 2>&1 && echo "OBSERVE z.removed: true" || echo "OBSERVE z.removed: false"
  pkill -KILL -f "Xvfb :86" 2>/dev/null || true
  [ "$keep" = 1 ] || find "$run" -mindepth 1 -maxdepth 1 \( -name home -o -name n2 \) -exec rm -rf {} +
}
trap cleanup EXIT
DEBIAN_FRONTEND=noninteractive apt-get install -y "$deb" >"$run/apt.log" 2>&1
set +e
node scripts/e2e/m5.mjs --run "$run" --deb "$deb" --port "$port" ${only:+--only "$only"} 2>&1 | tee "$run/e2e.log"
status=${PIPESTATUS[0]}
exit "$status"
