#!/usr/bin/env bash
# Runs the control plane on workerd; --check verifies the setup.
set -euo pipefail
exec node "$(cd "$(dirname "$0")/.." && pwd)/apps/control-plane/dev/dev-local.ts" "$@"
