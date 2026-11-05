#!/usr/bin/env bash
# M1 acceptance (docs/M1-PLAN.md §6). Builds everything, then runs scripts/e2e/m1.mjs on a fresh
# run dir: real workerd, the real node binary, Claude Code on deepseek-flash, phone Chromium.
# Spends four small model turns (scenarios a, r, s, b) plus any INCONCLUSIVE retries.
#
#   scripts/e2e-m1.sh [--only a,a2,r,s,b] [--log]
#
# Ends with `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>`; exits 0 only on PASS.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

pnpm install --frozen-lockfile --silent
pnpm -r --silent build
cargo build --release --locked -q -p alethio-node

run="$root/.e2e/run-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$run"
fuser -k -KILL 8795/tcp 8796/tcp >/dev/null 2>&1 || true

pids() { pgrep -f -- "$run" || true; }
cleanup() {
  local p
  p=$(pids)
  [ -n "$p" ] && kill -9 $p 2>/dev/null || true
}
trap cleanup EXIT

echo "RUN $run"
node scripts/e2e/m1.mjs --run "$run" --node-bin "$root/target/release/alethio-node" "$@" 2>&1 | tee "$run/e2e.log"
exit "${PIPESTATUS[0]}"
