# The Cloudflare machine image (docs/CLOUDFLARE-COMPUTE.md §3): the linux-x64 node, Node.js and
# the Codex and Pi harness trees from a staged desktop bundle, plus git. `prepare.mjs` fills
# bundle/ from `apps/desktop/stage.mjs --platform linux-x64` output. Ubuntu 24.04 matches the
# glibc the node is built against.
FROM ubuntu:24.04@sha256:fe81560990fae86dc4743202b2cb4d3df98d0bcf949173cecef15ce1127ef852
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
COPY bundle/ /opt/alethio/
COPY entrypoint.sh /opt/alethio/entrypoint.sh
ENV PATH=/opt/alethio/node/bin:/usr/local/bin:/usr/bin:/bin SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
ENTRYPOINT ["/opt/alethio/entrypoint.sh"]
