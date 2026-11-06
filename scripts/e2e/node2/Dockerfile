# Node 2 of scripts/e2e-m4.sh: a separate machine with its own filesystem, network namespace, hostname
# and node identity (docs/M4-PLAN.md §6). The build context holds `alethio-node`, built inside this
# same base image (glibc 2.36; the host's binary needs 2.39, docs/M4-P0.md row 9), and `harness/<id>/`
# trees from `pnpm --filter @alethio/harness-<id> deploy --legacy --prod`, one per harness P0 found ready,
# and `entry.sh`, which serves once the e2e has enrolled the node.
FROM node:22.23.3-bookworm@sha256:69a5713e7f4997e96d579aafd78734810e0dac0dd5ee4621d72c27a2891a4088
COPY alethio-node /usr/local/bin/alethio-node
COPY harness/ /opt/alethio/harness/
COPY entry.sh /usr/local/bin/entry.sh
USER node
WORKDIR /home/node
ENTRYPOINT ["/usr/local/bin/entry.sh"]
