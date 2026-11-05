#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
command -v node >/dev/null && command -v python3 >/dev/null
pkill -f "workerd serve --experimental $PWD/.run/" 2>/dev/null || true
npm ci --no-audit --no-fund --silent
exec node drive.mjs
