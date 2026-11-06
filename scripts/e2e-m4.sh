#!/usr/bin/env bash
# M4 acceptance (docs/M4-PLAN.md §6). Builds everything, then runs scripts/e2e/m4.mjs on a fresh
# run dir: real workerd, the deployed Worker alethio-dev, the release node binary on the host and in
# its own Docker container, real harness processes on deepseek-flash, stock git, phone Chromium.
#
#   scripts/e2e-m4.sh [--only k,n,w,g,m,x,h,f,p] [--keep] [--log] [--skip-cf]
#
# The port is E2E_M4_PORT (default 8850; +1 is the bridge listener on 172.17.0.1, +2 the egress
# relay, +3 node 2's forwarder; with --skip-cf +4/+5 the l2 workerd and +6 its closed relay). A second concurrent run exits at once on .e2e/m4.lock. Older
# .e2e/m4-* run dirs are deleted. Ends with `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>`; exits 0
# only on PASS (2 with --skip-cf when everything that ran passed).
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
port=${E2E_M4_PORT:-8850}
mkdir -p .e2e
exec 9>.e2e/m4.lock
if ! flock -n 9; then
  echo "VERDICT: FAIL another e2e-m4 run holds .e2e/m4.lock"
  exit 1
fi

docker info >/dev/null 2>&1 || { (dockerd >/tmp/dockerd.log 2>&1 &); for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 1; done; }
pnpm install --frozen-lockfile --silent
pnpm -r --silent build
cargo build --release --locked -q -p alethio-node
# Self-contained harness trees for node 2's image and the container provider (shared with P0).
for h in claude-code codex dsh pi; do
  [ -d ".probe/m4/deploy/$h/node_modules" ] || pnpm --filter "@alethio/harness-$h" deploy --legacy --prod ".probe/m4/deploy/$h" >/dev/null
done
docker run --rm --network none -v /root/.cargo:/root/.cargo -v /root/.rustup:/root/.rustup -v "$root:$root" -w "$root" \
  -e CARGO_TARGET_DIR="$root/target/bookworm" "$(node -e 'console.log(require("./scripts/e2e/images.json").images.find((i) => i.id === "node").ref)')" \
  /root/.cargo/bin/cargo build --release --locked --offline -q -p alethio-node

find .e2e -maxdepth 1 -name 'm4-*' -type d -exec rm -rf {} +
run="$root/.e2e/m4-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$run"
fuser -k -KILL $(for i in 0 1 2 3 4 5 6 7; do echo "$((port + i))/tcp"; done) >/dev/null 2>&1 || true

cleanup() {
  local p
  p=$(pgrep -f -- "$run" || true)
  [ -n "$p" ] && kill -9 $p 2>/dev/null || true
}
trap cleanup EXIT

echo "RUN $run"
NODE_USE_ENV_PROXY=1 E2E_M4_PORT=$port node scripts/e2e/m4.mjs --run "$run" "$@" 2>&1 | tee "$run/e2e.log"
exit "${PIPESTATUS[0]}"
