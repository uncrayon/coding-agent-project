#!/usr/bin/env bash
# M3 acceptance (docs/M3-PLAN.md §6). Builds everything, then runs scripts/e2e/m3.mjs on a fresh
# run dir: real workerd, the release node binary, real harness processes on deepseek-flash
# through the node's gateway and hub, the A2A SDK's own client and server, phone Chromium.
#
#   scripts/e2e-m3.sh [--only s,t,d,a,p] [--log]
#
# The port is E2E_M3_PORT (default 8810; +1 is the LAN listener, +2 the external A2A agent). A
# second concurrent run exits at once on .e2e/m3.lock. Older .e2e/m3-* run dirs are deleted.
# Ends with `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>`; exits 0 only on PASS.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
port=${E2E_M3_PORT:-8810}
mkdir -p .e2e
exec 9>.e2e/m3.lock
if ! flock -n 9; then
  echo "VERDICT: FAIL another e2e-m3 run holds .e2e/m3.lock"
  exit 1
fi

pnpm install --frozen-lockfile --silent
pnpm -r --silent build
cargo build --release --locked -q -p alethio-node

find .e2e -maxdepth 1 -name 'm3-*' -type d -exec rm -rf {} +
run="$root/.e2e/m3-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$run"
fuser -k -KILL "$port/tcp" "$((port + 1))/tcp" "$((port + 2))/tcp" >/dev/null 2>&1 || true

cleanup() {
  local p
  p=$(pgrep -f -- "$run" || true)
  [ -n "$p" ] && kill -9 $p 2>/dev/null || true
}
trap cleanup EXIT

echo "RUN $run"
E2E_M3_PORT=$port node scripts/e2e/m3.mjs --run "$run" --node-bin "$root/target/release/alethio-node" "$@" 2>&1 | tee "$run/e2e.log"
exit "${PIPESTATUS[0]}"
