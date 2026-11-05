#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")"
SPIKE="$PWD"

CELLD_IMAGE="ghcr.io/denoland/celld@sha256:22bca1b40a9e4c434cc149d8913d7eaafa9792961a8c05f9fecf921d416216dc" # tag 0.6.3
WRANGLER_PORT=8791
CELLD_PORT=8792
INSPECTOR_PORT=8793
STATE="$SPIKE/.state"
ESBUILD_BIN="$SPIKE/node_modules/@esbuild/linux-x64/bin/esbuild"
export WRANGLER_SEND_METRICS=false

cleanup() {
  [ -n "${WRANGLER_PID:-}" ] && kill "$WRANGLER_PID" 2>/dev/null
  pkill -f "persist-to $STATE/wrangler" 2>/dev/null
  docker rm -f m02-celld >/dev/null 2>&1
  return 0
}
trap cleanup EXIT
cleanup

rm -rf "$STATE" && mkdir -p "$STATE"
echo "== install pinned deps (wrangler 4.151.3, esbuild 0.28.2)"
npm ci --no-audit --no-fund >"$STATE/npm.log" 2>&1 || { echo "npm ci failed"; tail "$STATE/npm.log"; exit 1; }

wait_http() {
  for _ in $(seq 1 90); do
    curl -s -o /dev/null --max-time 2 "$1" && return 0
    sleep 1
  done
  return 1
}

run_wrangler() {
  echo "== target: wrangler dev (workerd, stand-in for Cloudflare) on :$WRANGLER_PORT"
  npx wrangler dev --config app/wrangler.jsonc --ip 127.0.0.1 --port "$WRANGLER_PORT" \
    --inspector-port "$INSPECTOR_PORT" --persist-to "$STATE/wrangler" \
    >"$STATE/wrangler.log" 2>&1 &
  WRANGLER_PID=$!
  if ! wait_http "http://127.0.0.1:$WRANGLER_PORT/sql-get/probe"; then
    echo "BLOCKED wrangler-dev: did not listen; see $STATE/wrangler.log"
    return 1
  fi
  node client.mjs "http://127.0.0.1:$WRANGLER_PORT" | tee "$STATE/wrangler.out"
  kill "$WRANGLER_PID" 2>/dev/null
}

ensure_docker() {
  docker info >/dev/null 2>&1 && return 0
  command -v dockerd >/dev/null || return 1
  (dockerd >"$STATE/dockerd.log" 2>&1 &)
  for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && return 0; sleep 1; done
  return 1
}

celld_dev() {
  local project="$1"; shift
  docker run "$@" --network host \
    -v "$project:/app" -v "$ESBUILD_BIN:/usr/local/bin/esbuild:ro" \
    -e CELLD_ESBUILD=/usr/local/bin/esbuild \
    "$CELLD_IMAGE" dev /app --host 127.0.0.1 --port "$CELLD_PORT" --clean --no-watch --logs
}

run_celld() {
  echo "== target: celld dev 0.6.3 (Docker) on :$CELLD_PORT"
  if ! ensure_docker; then
    echo "BLOCKED celld: no Docker daemon, and the install script needs github.com releases ($(curl -sS -o /dev/null -w '%{http_code}' https://github.com/denoland/celld/releases 2>&1))"
    return 1
  fi
  if ! docker pull -q "$CELLD_IMAGE" >"$STATE/pull.log" 2>&1; then
    echo "BLOCKED celld: docker pull failed: $(tail -1 "$STATE/pull.log")"
    return 1
  fi
  celld_dev "$SPIKE/app" -d --name m02-celld >/dev/null
  if ! wait_http "http://127.0.0.1:$CELLD_PORT/sql-get/probe"; then
    echo "BLOCKED celld: did not listen"; docker logs m02-celld 2>&1 | tail -20
    return 1
  fi
  node client.mjs "http://127.0.0.1:$CELLD_PORT" | tee "$STATE/celld.out"
  docker logs m02-celld >"$STATE/celld.log" 2>&1
  docker rm -f m02-celld >/dev/null
}

probe_celld_config() {
  local label="$1" patch="$2" dir="$STATE/probe-$1"
  mkdir -p "$dir" && cp -r app/src "$dir/"
  node -e '
    const fs = require("fs");
    const cfg = JSON.parse(fs.readFileSync("app/wrangler.jsonc", "utf8").replace(/^\s*"\$schema".*\n/m, ""));
    (new Function("cfg", process.argv[2]))(cfg);
    fs.writeFileSync(process.argv[1] + "/wrangler.jsonc", JSON.stringify(cfg, null, 2));
  ' "$dir" "$patch"
  docker rm -f m02-probe >/dev/null 2>&1
  celld_dev "$dir" -d --name m02-probe >/dev/null
  local verdict=""
  for _ in $(seq 1 60); do
    if [ "$(docker inspect -f '{{.State.Running}}' m02-probe)" = false ]; then
      verdict="rejected (exit $(docker inspect -f '{{.State.ExitCode}}' m02-probe)): $(docker logs m02-probe 2>&1 | grep -m1 '^Error')"
      break
    fi
    if curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$CELLD_PORT/sql-get/probe"; then
      verdict="accepted (dev server started)"
      break
    fi
    sleep 1
  done
  docker rm -f m02-probe >/dev/null 2>&1
  echo "OBSERVE celld_config_${label}: ${verdict:-no result in 60s}"
}

run_wrangler; WR=$?
run_celld; CE=$?

echo "== parity: diff of client OBSERVE lines, wrangler dev vs celld dev"
PARITY=unknown
if [ $WR = 0 ] && [ $CE = 0 ]; then
  while IFS= read -r line; do
    key="${line#OBSERVE }"; key="${key%%:*}"
    other=$(grep -F "OBSERVE $key:" "$STATE/celld.out")
    if [ "$line" = "$other" ]; then echo "OBSERVE parity_$key: identical"; else echo "OBSERVE parity_$key: DIFFERS"; fi
  done <"$STATE/wrangler.out"
  if diff -u --label wrangler-dev --label celld-dev "$STATE/wrangler.out" "$STATE/celld.out"; then
    PARITY=identical; echo "OBSERVE diff: empty"
  else
    PARITY=differs
  fi
  grep -q ERROR "$STATE/wrangler.out" "$STATE/celld.out" && PARITY=errors
fi

echo "== celld config restrictions (each is one change to a copy of app/wrangler.jsonc)"
if [ $CE = 0 ]; then
  probe_celld_config observability 'cfg.observability = { enabled: true }'
  probe_celld_config routes 'cfg.routes = [{ pattern: "example.com/*", zone_name: "example.com" }]'
  probe_celld_config workers_dev 'cfg.workers_dev = true'
  probe_celld_config migration_rename 'cfg.migrations.push({ tag: "v2", renamed_classes: [{ from: "Ledger", to: "Ledger2" }] }); cfg.durable_objects.bindings[1].class_name = "Ledger2"'
  probe_celld_config migration_delete 'cfg.migrations.push({ tag: "v2", deleted_classes: ["Ledger"] }); cfg.durable_objects.bindings.pop()'
  probe_celld_config nodejs_compat_flag 'cfg.compatibility_flags = ["nodejs_compat"]'
fi

echo "== cloudflare"
if npx wrangler deploy --config app/wrangler.jsonc --dry-run --outdir "$STATE/cf-dist" >"$STATE/cf-dry-run.log" 2>&1; then
  echo "OBSERVE cloudflare_deploy_dry_run: bundled ok ($(grep -o 'Total Upload: [^/]*' "$STATE/cf-dry-run.log"))"
else
  echo "OBSERVE cloudflare_deploy_dry_run: FAILED $(tail -3 "$STATE/cf-dry-run.log" | tr '\n' ' ')"
fi
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "BLOCKED cloudflare-deploy: no CLOUDFLARE_API_TOKEN or account in this container; run: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npx wrangler@4.151.3 deploy --config app/wrangler.jsonc && node client.mjs https://m0-2-portability.<subdomain>.workers.dev"
fi

case "$PARITY" in
  identical) echo "VERDICT: PARTIAL one unchanged bundle passes all 6 API checks identically on workerd (wrangler dev) and celld 0.6.3; real Cloudflare deploy blocked on a token" ;;
  *) echo "VERDICT: FAIL parity=$PARITY (wrangler=$WR celld=$CE); see $STATE" ;;
esac
