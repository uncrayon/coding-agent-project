#!/usr/bin/env bash
# Runs a command from this repo inside the "box": a privileged linux/amd64 Ubuntu 24.04 container
# built to behave like the cloud session's root container, for the Linux-only acceptance scripts
# (e2e-m1 to e2e-m5.1, test-all) that cannot run on macOS.
#
#   scripts/linux-box/run.sh [--build] [--out DIR] [--no-sync] -- <command...>
#
#   scripts/linux-box/run.sh -- scripts/e2e/desktop-preflight.sh --for e2e-m5.1
#   scripts/linux-box/run.sh -- scripts/e2e-m5.1.sh --only i
#   scripts/linux-box/run.sh -- scripts/test-all.sh
#   scripts/linux-box/run.sh -- bash                  # a shell in the box
#
# The command runs as root at the repo root inside the box, with a dockerd of its own running and
# the images in scripts/e2e/images.json pulled. run.sh exits with its exit status. Needs a native
# x86_64 Docker engine: from a Mac, forward a Linux machine's socket and point DOCKER_HOST at it,
#   ssh -fN -L "$TMPDIR/box.sock:/var/run/docker.sock" <linux-host>
#   DOCKER_HOST="unix://$TMPDIR/box.sock" scripts/linux-box/run.sh -- scripts/test-all.sh
# The first use builds the image (about 3 minutes, 5 GB).
#
#   --build      rebuild the image (built on first use anyway). Versions come from the repo's pin
#                files (scripts/e2e/tools.json, apps/desktop/bundle.json, package.json,
#                pnpm-workspace.yaml, .github/workflows/desktop.yml).
#   --out DIR    where the run's .e2e/ results are copied on the Mac afterwards, also when the
#                command fails (default <repo>/.e2e-linux, never synced into the box). Entries of the
#                same name from an earlier run are replaced; other files in DIR are left alone.
#   --no-sync    skip copying the working tree into the box (rerun the same tree).
#
# Before each run the Mac working tree is copied into the volume alethio-linux-box-src, mounted at
# /srv/alethio: git ls-files -co --exclude-standard, plus .git and .env; from a git worktree, .git
# is assembled from its own git dir and the main checkout's. Nested repos (such as
# .claude/worktrees/*) and the --out directory are skipped. The box never sees the Mac tree itself,
# so node_modules and target/ stay Linux-native. Each of target/, node_modules, .tools/, ~/.cargo,
# the pnpm store and the nested dockerd's images has a volume of its own, so reruns are incremental.
# Files keep their Mac mtimes, which is what lets cargo reuse target/: edit on the Mac, never in
# the box (an edit made there looks unchanged to cargo once a sync restores the older file).
# Start over with: docker volume rm $(docker volume ls -q --filter name=alethio-linux-box-)
# (node_modules and the src volume go together, since pnpm links between them).
#
# Rosetta (Docker Desktop's amd64 emulation on Apple silicon) cannot run the desktop e2e runs:
# pidfd_open fails with ENOSYS, so `alethio-node guard` stops at once; /proc/<pid>/exe is
# /run/rosetta/rosetta for every translated process; Node adds UV_USE_IO_URING to its own environ.
#
# Keys: .env at the repo root, plus DEEPSEEK_API_KEY, OPENROUTER_API_KEY and CLOUDFLARE_* when set
# in your shell (which win), go in with --env-file through a pipe: never argv, never a file.
# One run at a time per box (a lock in $TMPDIR, and the container name <box>-run). ALETHIO_BOX_NAME
# (default alethio-linux-box) names a second, independent box: its own volumes, network and lock;
# give it its own ALETHIO_BOX_SUBNET too. Override the
# box's network with ALETHIO_BOX_SUBNET; it must not overlap 172.17.0.0/16, which the nested
# dockerd's bridge uses (e2e-m4 needs 172.17.0.1).
set -euo pipefail
# comm needs its inputs in the order it compares in (see protocol-check.sh).
export LC_ALL=C
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
image=alethio-linux-box:ubuntu24.04
vol=${ALETHIO_BOX_NAME:-alethio-linux-box}
platform=linux/amd64
subnet=${ALETHIO_BOX_SUBNET:-10.231.0.0/24}
build=0
sync=1
out=$repo/.e2e-linux

die() { echo "linux-box: $*" >&2; exit 2; }
say() { echo "linux-box: $* (${SECONDS}s)" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --build) build=1; shift ;;
    --no-sync) sync=0; shift ;;
    --out) out=${2:?--out needs a directory}; shift 2 ;;
    --) shift; break ;;
    *) die "usage: scripts/linux-box/run.sh [--build] [--out DIR] [--no-sync] -- <command...>" ;;
  esac
done
[ $# -gt 0 ] || die "usage: scripts/linux-box/run.sh [--build] [--out DIR] [--no-sync] -- <command...>"
engine=$(docker info --format '{{.Architecture}} {{.OperatingSystem}}' 2>/dev/null) || die "no Docker engine (DOCKER_HOST=${DOCKER_HOST:-unset})"
case "$engine" in
  x86_64\ *) ;;
  *) die "the engine is $engine; the box needs a native x86_64 engine (see the top of this file)" ;;
esac
case $out in /*) ;; *) out=$PWD/$out ;; esac
out=${out%/}
rel_out=
case $out in "$repo"/*) rel_out=${out#"$repo"/} ;; esac

docker info >/dev/null 2>&1 || die "docker does not answer; start Docker Desktop"

lock=${TMPDIR:-/tmp}/$vol.lock
ctx=
cleanup() { rm -rf "$lock" ${ctx:+"$ctx"}; }
if ! mkdir "$lock" 2>/dev/null; then
  pid=$(cat "$lock/pid" 2>/dev/null || true)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then die "run.sh pid $pid is already using the box ($lock)"; fi
  rm -rf "$lock"
  mkdir "$lock"
fi
echo $$ >"$lock/pid"
trap cleanup EXIT
if [ -n "$(docker ps -q --filter "name=^$vol-run\$")" ]; then
  die "container $vol-run is still running (an earlier run.sh was killed?); docker rm -f $vol-run"
fi

if [ "$build" = 1 ] || ! docker image inspect "$image" >/dev/null 2>&1; then
  ctx=$(mktemp -d)
  mkdir "$ctx/pins"
  cp "$here/Dockerfile" "$here/entry.sh" "$ctx/"
  cp "$repo/scripts/e2e/tools.json" "$repo/apps/desktop/bundle.json" "$repo/package.json" \
    "$repo/pnpm-workspace.yaml" "$repo/.github/workflows/desktop.yml" "$ctx/pins/"
  docker build --platform "$platform" -t "$image" "$ctx"
  say "image built"
fi

docker network inspect "$vol" >/dev/null 2>&1 || docker network create --subnet "$subnet" "$vol" >/dev/null

# The box gets a plain .git directory. A worktree's .git is a file naming its own git dir (HEAD,
# index, per-worktree refs), which shares objects, refs and config with the main checkout's.
gitdir=$(git -C "$repo" rev-parse --absolute-git-dir)
common=$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)
git_files() {
  if [ "$gitdir" -ef "$common" ]; then
    find "$gitdir" \( -type f -o -type l \)
    return
  fi
  find "$gitdir" \( -type f -o -type l \) ! -path "$gitdir/commondir" ! -path "$gitdir/gitdir" ! -path "$gitdir/locked"
  (cd "$common" && find objects refs info hooks logs/refs config packed-refs shallow \( -type f -o -type l \) \
    ! -path 'refs/bisect/*' ! -path 'refs/worktree/*' ! -path 'refs/rewritten/*' 2>/dev/null || true) | sed "s|^|$common/|"
}
bre() { printf '%s' "$1" | sed 's/[].[*^$\\]/\\&/g'; }

if [ "$sync" = 1 ]; then
  list=$(mktemp)
  {
    git -C "$repo" -c core.quotepath=off ls-files -co --exclude-standard | sort -u \
      | comm -23 - <(git -C "$repo" ls-files -d | sort -u)
    [ ! -f "$repo/.env" ] || echo .env
    git_files
  } | grep -v -e '/$' -e '^\.e2e-linux/' ${rel_out:+-e "^$rel_out/"} | sort -u >"$list"
  # Both tars rename the git dirs to .git/: bsdtar (macOS) with -s, GNU tar with --transform.
  gitdir_re=$(bre "$gitdir") common_re=$(bre "$common")
  if tar --version | grep -q GNU; then
    pack=(-P --transform "s,^$gitdir_re/,.git/,S" --transform "s,^$common_re/,.git/,S")
  else
    pack=(--no-mac-metadata -s ",^$gitdir_re/,.git/," -s ",^$common_re/,.git/,")
  fi
  COPYFILE_DISABLE=1 tar -c -f - --no-recursion --no-xattrs "${pack[@]}" -C "$repo" -T "$list" \
    | docker run --rm -i --platform "$platform" -v "$vol-src:/srv" "$image" sync
  say "synced $(wc -l <"$list" | tr -d ' ') files"
  rm -f "$list"
fi

env_lines() {
  if [ -f "$repo/.env" ]; then
    sed -E -e 's/\r$//' -e '/^[[:space:]]*(#|$)/d' -e 's/^export[[:space:]]+//' \
      -e 's/^([A-Za-z_][A-Za-z0-9_]*)="(.*)"$/\1=\2/' -e "s/^([A-Za-z_][A-Za-z0-9_]*)='(.*)'\$/\1=\2/" "$repo/.env"
    echo
  fi
  local k
  for k in DEEPSEEK_API_KEY OPENROUTER_API_KEY CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN \
    CLOUDFLARE_ACCESS_KEY_ID CLOUDFLARE_SECRET_ACCESS_KEY CLOUDFLARE_S3_API_ENDPOINT; do
    [ -z "${!k:-}" ] || printf '%s=%s\n' "$k" "${!k}"
  done
}

tty=()
if [ -t 0 ] && [ -t 1 ]; then tty=(-it); fi
set +e
docker run --rm --name "$vol-run" ${tty[@]+"${tty[@]}"} --platform "$platform" --privileged --network "$vol" \
  --hostname alethio-box --shm-size 2g --env-file <(env_lines) \
  -v "$vol-src:/srv" -v "$vol-target:/srv/alethio/target" -v "$vol-nodemods:/srv/alethio/node_modules" \
  -v "$vol-tools:/srv/alethio/.tools" -v "$vol-cargo:/root/.cargo" -v "$vol-pnpm:/pnpm-store" \
  -v "$vol-docker:/var/lib/docker" \
  "$image" run -- "$@"
rc=$?
set -e
say "command exited $rc"

mkdir -p "$out"
stage=$(mktemp -d "$out.new.XXXXXX")
docker run --rm --platform "$platform" -v "$vol-src:/srv" "$image" collect \
  | tar -x -f - -C "$stage" --strip-components=1 2>/dev/null || true
for e in "$stage"/* "$stage"/.[!.]*; do
  [ -e "$e" ] || continue
  rm -rf "${out:?}/$(basename "$e")"
  mv "$e" "$out/"
done
rmdir "$stage"
say "results in $out"
exit "$rc"
