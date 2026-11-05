#!/usr/bin/env bash
# M2 acceptance (docs/M2-PLAN.md §6). Builds everything, then runs scripts/e2e/m2.mjs on a fresh
# run dir: real workerd, the release node binary, real harness processes on deepseek-flash
# through the node's gateway and hub, phone Chromium. Spends one small turn per harness plus any
# INCONCLUSIVE retry, under a hard ceiling of $0.02.
#
#   scripts/e2e-m2.sh [--harnesses claude-code,codex,dsh[,pi]] [--only s,h,d] [--log]
#
# The port is E2E_M2_PORT (default 8805). A second concurrent run exits at once on .e2e/m2.lock.
# Ends with `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>`; exits 0 only on PASS.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
port=${E2E_M2_PORT:-8805}
mkdir -p .e2e
exec 9>.e2e/m2.lock
if ! flock -n 9; then
  echo "VERDICT: FAIL another e2e-m2 run holds .e2e/m2.lock"
  exit 1
fi

pnpm install --frozen-lockfile --silent
pnpm -r --silent build
cargo build --release --locked -q -p alethio-node

run="$root/.e2e/m2-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$run"
fuser -k -KILL "$port/tcp" "$((port + 1))/tcp" >/dev/null 2>&1 || true

cleanup() {
  local p
  p=$(pgrep -f -- "$run" || true)
  [ -n "$p" ] && kill -9 $p 2>/dev/null || true
}
trap cleanup EXIT

echo "RUN $run"
E2E_M2_PORT=$port node scripts/e2e/m2.mjs --run "$run" --node-bin "$root/target/release/alethio-node" "$@" 2>&1 | tee "$run/e2e.log"
exit "${PIPESTATUS[0]}"
