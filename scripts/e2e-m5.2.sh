#!/usr/bin/env bash
# M5.2 acceptance (docs/M5.2-PLAN.md §6): builds a node with test-fake-upstream and runs
# scripts/e2e/m52.mjs, which prints OBSERVE, GAP, SKIP, PENDING and MANUAL lines and ends with
# `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>`, exiting 0 only on PASS. The lock is the script's own
# (.e2e/m52.lock, taken in m52.mjs), because macOS has no flock.
#
#   scripts/e2e-m5.2.sh [--leg hermetic|live|app <dmg>] [--only l,p,b,h,q,r,s,a,x,o,w] [--steps <ids>] [--keep] [--keep-login] [--no-build]
#   scripts/e2e-m5.2.sh --dry-run        the plan, checked from the code; starts nothing
#
# Base port E2E_M52_PORT (default 8890: +1 fake Anthropic, +2 fake OpenAI, +3 the control plane's
# second listener, +4 the node's local port). The hermetic leg never leaves loopback and uses no
# real key. The live and app legs are refused (`REFUSED gate_provisional`) while docs/M5.2-P0.md's
# GATE line says provisional; the live leg also needs ALETHIO_E2E_LIVE=1.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
build=1
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) build=0; shift ;;
    --leg|--only|--steps)
      [ "$1" = --leg ] && [ "${2:-}" = app ] && build=0
      args+=("$1" "${2:-}"); shift 2 ;;
    --dry-run) build=0; args+=("$1"); shift ;;
    --keep|--keep-login) args+=("$1"); shift ;;
    [!-]*) args+=("$1"); shift ;;
    *) echo "usage: scripts/e2e-m5.2.sh [--leg hermetic|live|app <dmg>] [--only list] [--keep] [--keep-login] [--no-build]" >&2; exit 2 ;;
  esac
done
if command -v brew >/dev/null 2>&1 && brew --prefix rustup >/dev/null 2>&1; then
  export PATH="$(brew --prefix rustup)/bin:$HOME/.cargo/bin:$PATH"
fi
mkdir -p .e2e
if [ "$build" = 1 ]; then
  node scripts/check-disk.mjs --need-gb 5
  pnpm install --frozen-lockfile --silent
  pnpm -r --silent build
  cargo build --locked -q -p alethio-node --features test-fake-upstream
fi
exec node scripts/e2e/m52.mjs ${args[@]+"${args[@]}"}
