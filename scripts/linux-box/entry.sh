#!/usr/bin/env bash
# Runs inside the box. Called by run.sh as: box-entry sync | collect | run -- <command...>
set -euo pipefail
repo=/srv/alethio
manifest=/srv/.manifest

start_dockerd() {
  if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
    # cgroup v2 nesting, as docker:dind does: free the root group so controllers can be delegated.
    mkdir -p /sys/fs/cgroup/init
    xargs -rn1 </sys/fs/cgroup/cgroup.procs >/sys/fs/cgroup/init/cgroup.procs || true
    sed -e 's/ / +/g' -e 's/^/+/' </sys/fs/cgroup/cgroup.controllers >/sys/fs/cgroup/cgroup.subtree_control || true
  fi
  mkdir -p "$repo/.e2e/linux-box"
  rm -f /var/run/docker.pid
  # e2e-m4 hard-codes the bridge address 172.17.0.1.
  dockerd --bip 172.17.0.1/16 >"$repo/.e2e/linux-box/dockerd.log" 2>&1 &
  for _ in $(seq 60); do docker info >/dev/null 2>&1 && return 0; sleep 1; done
  echo "box: dockerd did not answer in 60 s; tail of .e2e/linux-box/dockerd.log:" >&2
  tail -n 20 "$repo/.e2e/linux-box/dockerd.log" >&2
}

# The cloud session already had the images scripts/e2e/images.json pins; tests run them without pulling.
pull_pinned_images() {
  local ref
  for ref in $(jq -r '.images[].ref' "$repo/scripts/e2e/images.json" 2>/dev/null); do
    docker image inspect "$ref" >/dev/null 2>&1 && continue
    echo "box: pulling $ref" >&2
    docker pull -q "$ref" >/dev/null || echo "box: could not pull $ref" >&2
  done
}

stop_dockerd() {
  local pid
  pid=$(cat /var/run/docker.pid 2>/dev/null) || return 0
  kill "$pid" 2>/dev/null || return 0
  for _ in $(seq 30); do kill -0 "$pid" 2>/dev/null || return 0; sleep 1; done
}

case "${1:-}" in
  sync)
    # stdin: a tar of the files to place under $repo. Files a previous sync placed and this one did
    # not are removed; everything else (target/, node_modules, .e2e/, build output) is left alone.
    mkdir -p "$repo"
    new=$(mktemp)
    tar -x -v --quoting-style=literal -f - -C "$repo" --no-same-owner | sort >"$new"
    if [ -f "$manifest" ]; then
      comm -23 "$manifest" "$new" | while IFS= read -r f; do
        rm -f -- "$repo/$f"
        (cd "$repo" && rmdir -p --ignore-fail-on-non-empty -- "$(dirname "$f")" 2>/dev/null) || true
      done
    fi
    mv "$new" "$manifest"
    [ ! -f "$repo/.env" ] || chmod 600 "$repo/.env"
    ;;
  collect)
    cd "$repo"
    [ ! -d .e2e ] || tar -c --warning=no-file-ignored -f - .e2e || true
    ;;
  run)
    shift
    [ "${1:-}" != -- ] || shift
    start_dockerd
    pull_pinned_images
    cd "$repo"
    set +e
    "$@"
    rc=$?
    set -e
    stop_dockerd
    exit "$rc"
    ;;
  *)
    echo "usage: box-entry sync | collect | run -- <command...>" >&2
    exit 2
    ;;
esac
