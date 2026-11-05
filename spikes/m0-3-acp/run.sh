#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
command -v node >/dev/null && command -v cargo >/dev/null && command -v git >/dev/null
npm ci --no-audit --no-fund --silent
cargo build -q --release
BIN="$PWD/target/release/m0-3-acp"

# The child harnesses must not inherit the parent agent's session env
# (CLAUDE_CODE_*, ingress tokens), so start from an empty env plus an allowlist.
clean() {
  env -i PATH="$PATH" LANG=C.UTF-8 TERM=dumb \
    HTTPS_PROXY="${HTTPS_PROXY:-}" https_proxy="${https_proxy:-}" \
    HTTP_PROXY="${HTTP_PROXY:-}" http_proxy="${http_proxy:-}" \
    NO_PROXY="${NO_PROXY:-}" no_proxy="${no_proxy:-}" \
    NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-}" SSL_CERT_FILE="${SSL_CERT_FILE:-}" \
    NODE_OPTIONS="${NODE_OPTIONS:-}" "$@"
}

echo "OBSERVE versions: node=$(node --version) rustc=$(rustc --version | cut -d' ' -f2) claude=$(/opt/node22/bin/claude --version | cut -d' ' -f1) adapter=$(node -p "require('@agentclientprotocol/claude-agent-acp/package.json').version") dsh=$(node -p "require('@deepseek-ai/dsh/package.json').version") acp-crate=$(grep -A1 'name = "agent-client-protocol"' Cargo.lock | sed -n 2p | cut -d'"' -f2)"

out=$(mktemp)
for h in claude dsh; do
  echo "######## harness $h"
  clean "$BIN" "$h" | tee -a "$out"
done

pass=$(grep -c '^RESULT .*: PASS' "$out" || true)
rm -f "$out"
if [ "$pass" = 2 ]; then
  echo "VERDICT: PASS one Rust ACP client drove Claude Code (DeepSeek) and dsh through the same code path"
elif [ "$pass" = 1 ]; then
  echo "VERDICT: PARTIAL one of two harnesses passed every step; see STEP lines"
else
  echo "VERDICT: FAIL neither harness passed every step; see STEP lines"
fi
