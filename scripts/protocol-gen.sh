#!/usr/bin/env bash
# Regenerates packages/protocol/ts/src/generated from the alethio-protocol crate.
# Usage: scripts/protocol-gen.sh [out_dir]
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$root/packages/protocol/ts/src/generated}
raw=$(mktemp -d)
trap 'rm -rf "$raw"' EXIT
TS_RS_EXPORT_DIR="$raw" cargo test -q --locked --manifest-path "$root/Cargo.toml" -p alethio-protocol --lib export_bindings >/dev/null
node "$root/scripts/protocol-gen.mjs" "$raw" "$out"
