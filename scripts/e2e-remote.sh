#!/usr/bin/env bash
# Remote machines, step 1 (docs/REMOTE-MACHINES-PLAN.md), on two real machines: this host is the
# "laptop" (workerd control plane and the home node) and a container with its own disk is the
# "server", reachable only over a Docker network. Release node binaries on both, real harness
# processes, stock git. Builds everything, then runs scripts/e2e/remote.mjs.
#
#   scripts/e2e-remote.sh [--only a,b,c,d,e,f,g] [--keep] [--log] [--no-build]
#   scripts/e2e-remote.sh --live [--stand-in]
#
# The default run uses a scripted model and needs no key: the nodes reach it at api.deepseek.com
# through a proxy on the run's network that only the test's own CA vouches for. --live uses
# DeepSeek (DEEPSEEK_API_KEY from the environment or a .env at this checkout's or the main one's
# root); --live --stand-in runs the same flow against the scripted model, with no key.
#
# Needs Linux, Docker (set DOCKER_HOST if the current context is not the local daemon), openssl,
# git, cargo, pnpm and Playwright's Chromium, as an ordinary user. The port is E2E_REMOTE_PORT
# (default 8930, through +6). A second concurrent run exits at once on .e2e/remote.lock. What an
# earlier run of this checkout left running is stopped, and only that. A passed run's dir is
# deleted by the next run; the newest E2E_REMOTE_KEEP_FAILED (default 3) others stay. Ends with
# `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>`; exits 0 only on PASS (2 on INCONCLUSIVE).
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
port=${E2E_REMOTE_PORT:-8930}
build=1
args=()
keep=0
for a in "$@"; do
  case "$a" in
    --no-build) build=0 ;;
    --keep) keep=1; args+=("$a") ;;
    *) args+=("$a") ;;
  esac
done
mkdir -p .e2e
exec 9>.e2e/remote.lock
if ! flock -n 9; then
  echo "VERDICT: FAIL another e2e-remote run holds .e2e/remote.lock"
  exit 1
fi
# Every way out ends with a verdict: a step that fails before the run prints its own.
trap 'echo "VERDICT: FAIL e2e-remote.sh line $LINENO: $BASH_COMMAND"' ERR
# Before the preflight: remote.mjs imports packages.
[ "$build" = 0 ] || pnpm install --frozen-lockfile --silent
node scripts/e2e/remote.mjs --preflight ${args[@]+"${args[@]}"} | tee .e2e/preflight.log || {
  code=$?
  grep -q '^VERDICT' .e2e/preflight.log || echo "VERDICT: FAIL the preflight crashed (exit $code)"
  exit "$code"
}

image=$(node -e 'console.log(require("./scripts/e2e/images.json").images.find((i) => i.id === "node").ref)')
if [ "$build" = 1 ]; then
  pnpm -r --silent build
  cargo build --release --locked -q -p alethio-node
  # The server's binary links against the image's older glibc, so it is built inside the image
  # with this user's toolchain and crate downloads, both read-only.
  sysroot=$(rustc --print sysroot)
  cargo_home="$root/target/bookworm/cargo-home"
  mkdir -p "$cargo_home/registry"
  docker run --rm --network none -u "$(id -u):$(id -g)" -e HOME=/tmp -e CARGO_HOME="$cargo_home" -e CARGO_TARGET_DIR="$root/target/bookworm" \
    -e PATH="$sysroot/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    -v "$sysroot:$sysroot:ro" -v "$root:$root" -v "${CARGO_HOME:-$HOME/.cargo}/registry:$cargo_home/registry:ro" -w "$root" \
    "$image" "$sysroot/bin/cargo" build --release --locked --offline -q -p alethio-node
  # Self-contained harness trees: the server mounts them alone, so pnpm's links must not leave them.
  for h in codex dsh opencode pi; do
    rm -rf ".probe/remote/deploy/$h"
    pnpm --filter "@alethio/harness-$h" deploy --legacy --prod ".probe/remote/deploy/$h" >/dev/null
  done
fi

# Pids of the processes an e2e-remote run under $1 (a run dir, or the prefix of them all) started.
ours() {
  local d v
  for d in /proc/[0-9]*; do
    [ "${d#/proc/}" = "$$" ] && continue
    v=$(tr '\0' '\n' 2>/dev/null <"$d/environ" | sed -n 's/^E2E_REMOTE_RUN=//p' || true)
    if tr '\0' ' ' 2>/dev/null <"$d/cmdline" | grep -qF -- "$1" || [[ -n $v && $v == "$1"* ]] || [[ "$(readlink "$d/cwd" 2>/dev/null)" == "$1"* ]]; then
      echo "${d#/proc/}"
    fi
  done
}
docker_clean() {
  docker ps -aq --filter "label=alethio.e2e-remote=$root" | xargs -r docker rm -f >/dev/null &&
    docker network ls -q --filter "label=alethio.e2e-remote=$root" | xargs -r docker network rm >/dev/null
}

left=$(ours "$root/.e2e/remote-")
[ -n "$left" ] && kill -9 $left 2>/dev/null || true
# The ERR trap does not reach into a function.
docker_clean || {
  echo "VERDICT: FAIL docker did not answer (is DOCKER_HOST the local daemon?)"
  exit 1
}
kept=0
for d in $(find .e2e -maxdepth 1 -name 'remote-*' -type d | sort -r); do
  if grep -qE '^VERDICT: PASS' "$d/e2e.log" 2>/dev/null || [ "$kept" -ge "${E2E_REMOTE_KEEP_FAILED:-3}" ]; then
    rm -rf "$d"
  else
    kept=$((kept + 1))
    echo "KEPT $d ($(grep -m1 '^VERDICT' "$d/e2e.log" 2>/dev/null | cut -c1-120 || echo 'no verdict'))"
  fi
done
run="$root/.e2e/remote-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$run"

cleanup() {
  local p
  p=$(ours "$run")
  [ -n "$p" ] && kill -9 $p 2>/dev/null || true
  # --keep leaves the server and its network to look at; the next run removes them.
  [ "$keep" = 1 ] || docker_clean
}
trap cleanup EXIT

trap - ERR
echo "RUN $run"
E2E_REMOTE_RUN=$run E2E_REMOTE_PORT=$port node scripts/e2e/remote.mjs --run "$run" ${args[@]+"${args[@]}"} 2>&1 | tee "$run/e2e.log"
exit "${PIPESTATUS[0]}"
