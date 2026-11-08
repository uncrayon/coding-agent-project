# syntax=docker/dockerfile:1
# The box: Ubuntu 24.04 x86_64 with what the Linux-only acceptance scripts need. run.sh stages this
# file, entry.sh and the repo's pin files (tools.json, bundle.json, package.json, pnpm-workspace.yaml,
# desktop.yml) into one build context, so every version below comes from the repo, not from here.
# Pinned by digest like every image in scripts/e2e/images.json (scripts/check-pins.mjs reads this
# FROM line, so images.json needs the id "linux-box-base" with this exact ref). The digest is the
# multi-arch index; run.sh builds with --platform linux/amd64.
FROM ubuntu:24.04@sha256:fe81560990fae86dc4743202b2cb4d3df98d0bcf949173cecef15ce1127ef852

ARG DEBIAN_FRONTEND=noninteractive
# The day tools.json's apt pins were taken. Used only when the live archive no longer has them.
ARG SNAPSHOT=20261106T000000Z
ARG CLAUDE_CODE_VERSION=2.1.318

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl jq xz-utils git build-essential pkg-config util-linux sqlite3 \
      python3 python3-venv psmisc procps iproute2 hostname lsof file unzip ripgrep tini \
      xvfb xauth dbus dbus-x11 libglib2.0-bin libdbus-1-dev \
      docker.io iptables \
 && rm -rf /var/lib/apt/lists/*

COPY pins/tools.json /pins/tools.json
RUN set -eux; \
    spec=$(jq -r '.apt[] | "\(.package)=\(.version)"' /pins/tools.json | tr '\n' ' '); \
    apt-get update; \
    if ! apt-get install -y $spec; then \
      printf 'Types: deb\nURIs: https://snapshot.ubuntu.com/ubuntu/%s\nSuites: noble noble-updates noble-security\nComponents: main universe\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n' "$SNAPSHOT" > /etc/apt/sources.list.d/ubuntu.sources; \
      apt-get update -o Acquire::Check-Valid-Until=false; \
      apt-get install -y -o Acquire::Check-Valid-Until=false $spec; \
    fi; \
    rm -rf /var/lib/apt/lists/*

COPY pins/bundle.json /pins/bundle.json
RUN set -eux; \
    url=$(jq -r '.node_runtime["linux-x64"].url' /pins/bundle.json); \
    sha=$(jq -r '.node_runtime["linux-x64"].sha256' /pins/bundle.json); \
    curl -fsSL "$url" -o /tmp/node.tar.xz; \
    echo "$sha  /tmp/node.tar.xz" | sha256sum -c -; \
    mkdir -p /opt/node22; \
    tar -xJf /tmp/node.tar.xz -C /opt/node22 --strip-components=1; \
    rm /tmp/node.tar.xz
ENV PATH=/opt/node22/bin:${PATH}

# The e2e scripts default CLAUDE_BIN to /opt/node22/bin/claude (the cloud session had 2.1.318 there).
COPY pins/package.json /pins/package.json
RUN set -eux; \
    pm=$(jq -r .packageManager /pins/package.json); \
    npm install -g "${pm%%+*}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"; \
    npm cache clean --force; \
    pnpm --version; claude --version

COPY pins/pnpm-workspace.yaml /pins/pnpm-workspace.yaml
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN set -eux; \
    v=$(sed -nE 's/^[[:space:]]*playwright:[[:space:]]*"?([0-9.]+)"?.*/\1/p' /pins/pnpm-workspace.yaml); \
    npx --yes "playwright@$v" install --with-deps chromium; \
    chmod -R a+rX /ms-playwright; \
    rm -rf /var/lib/apt/lists/* /root/.npm; \
    if find /ms-playwright -type f \( -name headless_shell -o -name chrome-headless-shell -o -name chrome \) -exec ldd {} + | grep 'not found'; then exit 1; fi

COPY pins/desktop.yml /pins/desktop.yml
ENV RUSTUP_HOME=/root/.rustup CARGO_HOME=/root/.cargo
ENV PATH=/root/.cargo/bin:${PATH}
RUN set -eux; \
    v=$(sed -nE 's/.*rustup default ([0-9.]+).*/\1/p' /pins/desktop.yml | head -1); \
    curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain "$v"; \
    rustc --version; cargo --version

# uid 30033 is the one the cloud session's alethio-e2e had.
RUN useradd --uid 30033 --create-home --shell /bin/bash alethio-e2e \
 && mkdir -p /srv/alethio /pnpm-store \
 && apt-get update
ENV npm_config_store_dir=/pnpm-store

COPY entry.sh /usr/local/bin/box-entry
RUN chmod 755 /usr/local/bin/box-entry
WORKDIR /srv/alethio
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/box-entry"]
