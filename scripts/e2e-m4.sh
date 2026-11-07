#!/usr/bin/env bash
# M4 acceptance (docs/M4-PLAN.md §6). Builds everything, then runs scripts/e2e/m4.mjs on a fresh
# run dir: real workerd, the deployed Worker alethio-dev, the release node binary on the host and in
# its own Docker container, real harness processes on deepseek-flash, stock git, phone Chromium.
#
#   scripts/e2e-m4.sh [--only k,n,w,g,m,x,h,f,p] [--keep] [--log] [--skip-cf]
#
# The port is E2E_M4_PORT (default 8850; +1 is the bridge listener on 172.17.0.1, +2 the egress
# relay, +3 node 2's forwarder; with --skip-cf +4/+5 the l2 workerd and +6 its closed relay; +7
# Celld). A second concurrent run exits at once on .e2e/m4.lock. What an earlier run left running is
# stopped, and only that: processes whose command line, E2E_M4_RUN or working directory names one
# of this checkout's .e2e/m4-* run dirs, and containers labelled with this checkout. A port still
# held by anything else fails the run instead. Older .e2e/m4-* run dirs are deleted, except the
# newest E2E_M4_KEEP_FAILED (default 3) that did not pass. Ends with
# `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>`; exits 0 only on PASS (2 with --skip-cf when
# everything that ran passed).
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

# Pids of the processes an e2e-m4 run under $1 (a run dir, or the prefix of them all) started.
ours() {
  local d v
  for d in /proc/[0-9]*; do
    [ "${d#/proc/}" = "$$" ] && continue
    v=$(tr '\0' '\n' 2>/dev/null <"$d/environ" | sed -n 's/^E2E_M4_RUN=//p')
    if tr '\0' ' ' 2>/dev/null <"$d/cmdline" | grep -qF -- "$1" || [[ -n $v && $v == "$1"* ]] || [[ "$(readlink "$d/cwd" 2>/dev/null)" == "$1"* ]]; then
      echo "${d#/proc/}"
    fi
  done
}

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

left=$(ours "$root/.e2e/m4-")
[ -n "$left" ] && kill -9 $left 2>/dev/null || true
docker ps -aq --filter "label=alethio.e2e-m4=$root" | xargs -r docker rm -f >/dev/null
ports=$(for i in 0 1 2 3 4 5 6 7; do echo "$((port + i))/tcp"; done)
for _ in $(seq 1 20); do
  held=$(fuser $ports 2>/dev/null | tr -s ' ' || true)
  [ -z "$held" ] && break
  sleep 0.5
done
if [ -n "$held" ]; then
  echo "VERDICT: FAIL ports $port to $((port + 7)) are held by pid$held, which no e2e-m4 run of $root started"
  exit 1
fi
# A passed run's dir goes; a failed, inconclusive or crashed one stays for its evidence, the newest
# E2E_M4_KEEP_FAILED (default 3) of them.
kept=0
for d in $(find .e2e -maxdepth 1 -name 'm4-*' -type d | sort -r); do
  if grep -qE '^VERDICT: PASS|LOCAL PASS' "$d/e2e.log" 2>/dev/null || [ "$kept" -ge "${E2E_M4_KEEP_FAILED:-3}" ]; then
    rm -rf "$d"
  else
    kept=$((kept + 1))
    echo "KEPT $d ($(grep -m1 '^VERDICT' "$d/e2e.log" 2>/dev/null | cut -c1-120 || echo 'no verdict'))"
  fi
done
run="$root/.e2e/m4-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$run"

cleanup() {
  local p
  p=$(ours "$run")
  [ -n "$p" ] && kill -9 $p 2>/dev/null || true
}
trap cleanup EXIT

echo "RUN $run"
E2E_M4_RUN=$run NODE_USE_ENV_PROXY=1 E2E_M4_PORT=$port node scripts/e2e/m4.mjs --run "$run" "$@" 2>&1 | tee "$run/e2e.log"
exit "${PIPESTATUS[0]}"
