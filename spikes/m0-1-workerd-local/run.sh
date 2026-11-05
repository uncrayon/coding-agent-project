#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
command -v node >/dev/null && command -v python3 >/dev/null && command -v strip >/dev/null && command -v xz >/dev/null
npm ci --no-audit --no-fund --silent
exec node harness.mjs
