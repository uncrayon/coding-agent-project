#!/usr/bin/env bash
# Runs every suite that exists in the repo. Makes no model calls.
set -uo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
passed=0
failed=()

run() {
  local name=$1
  shift
  echo "== $name: $*"
  if "$@"; then
    echo "PASS $name"
    passed=$((passed + 1))
  else
    echo "FAIL $name"
    failed+=("$name")
  fi
}

run pins node scripts/check-pins.mjs
run secret-scan scripts/secret-scan.sh --self-test
run script-tests node --test scripts/*.test.mjs
run typecheck pnpm -r --if-present typecheck
run protocol scripts/protocol-check.sh
run cargo cargo test --workspace --locked -q --features alethio-node/test-auto-allow
if docker info >/dev/null 2>&1; then
  run cargo-docker cargo test -p alethio-node --locked -q --features docker,test-auto-allow --test container --test dolt
else
  echo "SKIP cargo-docker: docker info does not answer"
fi
run pnpm-test pnpm -r --if-present test
[ -x scripts/dev-local.sh ] && run dev-local scripts/dev-local.sh --check
[ -f scripts/e2e/view.mjs ] && run web-view node scripts/e2e/view.mjs --screens --settings --session --tree --machines --replication --inbox

if [ ${#failed[@]} -gt 0 ]; then
  echo "FAILED ${failed[*]}"
  exit 1
fi
echo "ALL GREEN $passed suites"
