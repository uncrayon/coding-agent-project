#!/usr/bin/env bash
# One real turn per harness through alethio-node's supervisor (run-once, feature test-auto-allow):
# the stamp skill, the tickets MCP server behind the hub, deepseek-flash through the gateway.
# Spends one small model turn per harness.
#
#   scripts/smoke-acp.sh [--harness claude-code|codex|dsh|pi] [--effort low]
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cargo build -q --manifest-path "$root/Cargo.toml" -p alethio-node --features test-auto-allow --target-dir "$root/target/test-auto-allow"
exec node "$root/scripts/smoke-acp.mjs" --bin "$root/target/test-auto-allow/debug/alethio-node" "$@"
