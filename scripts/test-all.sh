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
run script-tests node --test scripts/*.test.mjs scripts/e2e/forward.test.mjs scripts/e2e/remote-checks.test.mjs
run typecheck pnpm -r --if-present typecheck
run protocol scripts/protocol-check.sh
run cargo cargo test --locked -q --features alethio-node/test-auto-allow
run cargo-fake-upstream cargo test --locked -q --features alethio-node/test-auto-allow,alethio-node/test-fake-upstream
if [ "$(uname)" = Darwin ] || pkg-config --exists webkit2gtk-4.1; then
  run desktop cargo test -p alethio-desktop --locked -q
else
  echo "SKIP desktop: webkit2gtk-4.1 missing"
fi
if docker info >/dev/null 2>&1; then
  run cargo-docker cargo test -p alethio-node --locked -q --features docker,test-auto-allow --test container --test dolt
else
  echo "SKIP cargo-docker: docker info does not answer"
fi
run pnpm-test pnpm -r --if-present test
[ -x scripts/dev-local.sh ] && run dev-local scripts/dev-local.sh --check
[ -f scripts/e2e/view.mjs ] && run web-view node scripts/e2e/view.mjs --screens --settings --session --tree --machines --replication --inbox
[ -f scripts/e2e/view.mjs ] && run web-parity node scripts/e2e/view.mjs --parity
run web-html node scripts/check-web-html.mjs
run site-tokens node scripts/check-site-tokens.mjs
run design-tokens node design/rotulo/build.mjs --check
run site-worker node site/test/worker.mjs
run site-view node site/test/view.mjs
[ -f scripts/e2e/view.mjs ] && run web-view-desktop node scripts/e2e/view.mjs --screens --settings --session --tree --machines --desktop --design
run workflow node scripts/check-workflow.mjs .github/workflows/desktop.yml .github/workflows/release.yml
run workflow-self-test node scripts/check-workflow.mjs --self-test
run check-bundle node scripts/check-bundle.mjs --self-test
run ci-mac-dry-run scripts/ci-mac-dry-run.sh
run product-name bash -c '! rg -n --fixed-strings "$(node -p "require(\"./product.json\").name")" apps/web/src apps/web/public apps/desktop/ui apps/desktop/src-tauri/src apps/desktop/src-tauri/tauri.conf.json'

echo "== desktop-preflight (informational): scripts/e2e/desktop-preflight.sh --for e2e-m5.1 --check"
scripts/e2e/desktop-preflight.sh --for e2e-m5.1 --check || true

if [ ${#failed[@]} -gt 0 ]; then
  echo "FAILED ${failed[*]}"
  exit 1
fi
echo "ALL GREEN $passed suites"
