#!/bin/sh
# A Cloudflare machine's first process. The relay Worker passes the node's identity in the
# environment; it is written to the node's own node.sqlite and dropped from the environment of
# everything that follows. Model keys are the placeholder the Worker replaces on egress.
set -eu
CA=/etc/cloudflare/certs/cloudflare-containers-ca.crt
if [ -f "$CA" ]; then
  cp "$CA" /usr/local/share/ca-certificates/cloudflare-containers-ca.crt
  update-ca-certificates >/dev/null 2>&1 || echo "entrypoint: could not add the Cloudflare CA" >&2
fi
D=/data/node
W=/data/work
umask 077
mkdir -p "$D" "$W"
N=/opt/alethio/bin/alethio-node
printf %s "$ALETHIO_NODE_TOKEN" | "$N" cloudflare adopt --data "$D" --cp "$ALETHIO_CP_URL" --node "$ALETHIO_NODE_ID" \
  --name "$ALETHIO_MACHINE_NAME" --token-stdin --work-root "$W" --node-bin /opt/alethio/node/bin/node \
  --harness-dir /opt/alethio/harness --models "${ALETHIO_MODELS:-deepseek-flash,openrouter/deepseek-v4.1-flash}" >/dev/null
for p in $(echo "${ALETHIO_PROVIDERS:-}" | tr ',' ' '); do
  printf proxy-injected | "$N" secrets set "provider/$p" --stdin --data "$D" >/dev/null
done
exec env -u ALETHIO_NODE_TOKEN -u ALETHIO_NODE_ID "$N" serve --data "$D" --features cloudflare_compute \
  --claude-bin none --max-live-sessions "${ALETHIO_MAX_LIVE:-2}"
