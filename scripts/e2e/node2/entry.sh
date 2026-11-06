#!/bin/sh
# Node 2's entrypoint: waits for the e2e to enroll it through `docker exec` (it writes
# /home/node/data/enrolled), then serves. A restarted container serves at once.
while [ ! -f /home/node/data/enrolled ]; do sleep 0.2; done
exec /usr/local/bin/alethio-node serve --data /home/node/data --harness-proxy-env drop \
  --gateway-test-limits max_calls=150,max_output_tokens=4096 --cp-failover-ms 10000
