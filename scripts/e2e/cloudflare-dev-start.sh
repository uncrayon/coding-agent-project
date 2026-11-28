#!/usr/bin/env bash
# Local check of a Cloudflare machine's start (docs/CLOUDFLARE-COMPUTE.md §8), with no Cloudflare
# account: the relay Worker under `wrangler dev`, its container on a local Docker engine. Needs
# Linux with Docker on the same host (run it in the box:
#   scripts/linux-box/run.sh -- scripts/e2e/cloudflare-dev-start.sh
# and a linux-x64 stage at .e2e/cf-stage/resources, from apps/desktop/stage.mjs).
# Passes when /machine/1/start answers running, the container is still running 30 s later, and the
# node in it has dialed the control plane through the intercepted host (the relay answers
# bridge_offline, since no bridge is connected here).
set -uo pipefail
cd "$(dirname "$0")/../.."
repo=$PWD
work=$(mktemp -d)
trap 'kill "${dev:-0}" 2>/dev/null || true; rm -rf "$work"' EXIT

node apps/compute/build.mjs
node apps/compute/container/prepare.mjs .e2e/cf-stage/resources >/dev/null
cp apps/compute/dist/worker.js "$work/"
node -e '
const [dir, img] = process.argv.slice(1);
const c = { name: "alethio-compute-dev", main: "worker.js", no_bundle: true, compatibility_date: "2026-11-01",
  containers: [{ class_name: "NodeContainer", image: `${img}/Dockerfile`, image_build_context: img, instance_type: "basic", max_instances: 1 }],
  durable_objects: { bindings: [{ name: "BRIDGE", class_name: "BridgeDO" }, { name: "MACHINE", class_name: "NodeContainer" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["BridgeDO", "NodeContainer"] }] };
require("fs").writeFileSync(`${dir}/wrangler.jsonc`, JSON.stringify(c, null, 1));' "$work" "$repo/apps/compute/container"
secret=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
printf 'RELAY_SECRET=%s\nNODE_1="node:01JCF00000000000000000000A devtoken"\nKEY_deepseek=dummy\n' "$secret" > "$work/.dev.vars"
wrangler=$(ls "$repo"/node_modules/.pnpm/node_modules/.bin/wrangler "$repo"/apps/control-plane/node_modules/.bin/wrangler 2>/dev/null | head -1)
log=$(mktemp)
(cd "$work" && CI=1 WRANGLER_SEND_METRICS=false "$wrangler" dev --local --port 8799 >"$log" 2>&1) &
dev=$!
for _ in $(seq 1 600); do grep -qE "Ready on|ERROR" "$log" && break; sleep 1; done
grep -q "Ready on" "$log" || { echo "FAIL dev.ready"; tail -20 "$log"; exit 1; }

start=$(curl -s -m 120 -X POST -H "authorization: Bearer $secret" http://127.0.0.1:8799/machine/1/start)
echo "start: $start"
sleep 30
status=$(curl -s -H "authorization: Bearer $secret" http://127.0.0.1:8799/machine/1/status)
echo "status after 30 s: $status"
box=$(docker ps --format '{{.ID}} {{.Image}}' | grep -v proxy-everything | grep -i nodecontainer | awk '{print $1}' | head -1)
echo "container: ${box:-none}"
if [ -n "$box" ]; then docker logs "$box" 2>&1 | grep -E "serve:|connector|harness" | head -12 || true; fi
grep -E "node/connect|ERROR" "$log" | tail -5 || true
ok=1
[[ $start == *'"running":true'* ]] || { echo "FAIL dev.start"; ok=0; }
[[ $status == *'"running":true'* ]] || { echo "FAIL dev.still_running"; ok=0; }
if ! { [ -n "$box" ] && docker logs "$box" 2>&1 | grep -qiE "connector|bridge_offline|503"; }; then echo "FAIL dev.dialed_cp"; ok=0; fi
if [ "$ok" = 1 ]; then echo "PASS cloudflare-dev-start"; exit 0; fi
echo "--- docker ps -a"; docker ps -a --format '{{.ID}} {{.Image}} {{.Status}} {{.Names}}' | head
echo "--- docker events"; docker events --since 3m --until 0s --filter type=container --format '{{.Action}} {{.Actor.Attributes.image}} exit={{.Actor.Attributes.exitCode}}' | grep -v exec_ | tail -20
for c in $(docker ps -aq --filter ancestor=cloudflare-dev/nodecontainer 2>/dev/null) $(docker ps -aq | head -3); do echo "--- logs $c"; docker logs "$c" 2>&1 | tail -15; done
echo "--- wrangler log"; grep -iE "contain|error|docker" "$(ls -t /root/.config/.wrangler/logs/*.log | head -1)" | grep -v transferring | tail -30
exit 1
