#!/usr/bin/env bash
# M0-5 baby Pando: stock git against a Worker + RepoDO on bare workerd.
set -euo pipefail
cd "$(dirname "$0")"
source ./lib.sh

P_MAIN=8811 P_ALL=8812 P_DISK=8813 P_BENCH=8814
STARTED=()
cleanup() { for n in "${STARTED[@]:-}"; do [ -n "$n" ] && stop_workerd "$n"; done; }
trap cleanup EXIT
up() { start_workerd "$@"; STARTED+=("$1"); }
down() { stop_workerd "$1"; }
observe() { echo "OBSERVE $1: $2"; }
blocked() { echo "BLOCKED $1: $2"; }
indent() { sed 's/^/    /'; }
ms_since() { echo $(( ($(date +%s%N) - $1) / 1000000 )); }
jlog() { curl -s "http://127.0.0.1:$1/$2.git/_log" | node logq.mjs "$3"; }
jstate() { curl -s "http://127.0.0.1:$1/$2.git/_state" | node logq.mjs "$3"; }
FAILS=()
check() { if [ "$2" = "$3" ]; then observe "$1" "PASS ($2)"; else observe "$1" "FAIL (got $2, want $3)"; FAILS+=("$1"); fi; }

echo "== setup"
npm ci --no-audit --no-fund --silent
mkdir -p dist
if command -v cargo > /dev/null && rustup target add wasm32-wasip1 > /dev/null 2>&1; then
  (cd gix-wasm && cargo build --release --target wasm32-wasip1 --quiet)
  cp gix-wasm/target/wasm32-wasip1/release/gixidx.wasm dist/gixidx.wasm
else
  blocked gix-wasm "cargo or the wasm32-wasip1 target is missing; gix variants will error"
  printf '\0asm\1\0\0\0' > dist/gixidx.wasm
fi
node build.mjs
observe versions "workerd $("$WORKERD" --version | awk '{print $2}'), git $(git --version | awk '{print $3}'), node $(node --version), isomorphic-git $(node -p "require('./node_modules/isomorphic-git/package.json').version"), pako $(node -p "require('./node_modules/pako/package.json').version"), gix-pack 0.77.0"
observe bundle_bytes "worker.js $(wc -c < dist/worker.js), gixidx.wasm $(wc -c < dist/gixidx.wasm)"

rm -rf "$RUN"
mkdir -p "$RUN"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=$RUN/gitconfig GIT_TERMINAL_PROMPT=0
git config --global user.name agent
git config --global user.email agent@example.com
git config --global init.defaultBranch main
git config --global advice.detachedHead false
W=$RUN/w
mkdir -p "$W"

git init -q --bare "$W/seed.git"
node gen-repo.mjs 300 400 1 | git -C "$W/seed.git" fast-import --quiet
observe seed_repo "300 files, 400 commits, main=$(git -C "$W/seed.git" rev-parse main)"

commit_file() { # repo path message
  echo "$3 $(date +%s%N)" >> "$1/$2"
  git -C "$1" add "$2"
  git -C "$1" commit -qm "$3"
}

up main $P_MAIN lean trunk sqlite
ORIGIN=http://127.0.0.1:$P_MAIN/demo.git

echo "== (1) push a new repo, clone it elsewhere, compare trees"
git clone -q "$W/seed.git" "$W/A"
git -C "$W/A" remote set-url origin "$ORIGIN"
t=$(date +%s%N)
git -C "$W/A" push origin main 2>&1 | indent
observe push_initial "$(ms_since "$t") ms wall, pack $(jlog $P_MAIN demo 'pushes[0].packBytes') bytes, $(jlog $P_MAIN demo 'pushes[0].packObjects') objects"
t=$(date +%s%N)
git clone -q "$ORIGIN" "$W/B"
observe clone_initial "$(ms_since "$t") ms wall, sent $(jlog $P_MAIN demo 'fetches[0].packs') stored pack(s), $(jlog $P_MAIN demo 'fetches[0].storedBytes') bytes"
check clone_tree_sha "$(git -C "$W/B" rev-parse 'HEAD^{tree}')" "$(git -C "$W/A" rev-parse 'HEAD^{tree}')"
check clone_files_identical "$(diff -r --exclude=.git "$W/A" "$W/B" > /dev/null && echo identical || echo differ)" identical
check clone_fsck "$(git -C "$W/B" fsck --full --strict > /dev/null 2>&1 && echo clean || echo errors)" clean
git clone -q "$ORIGIN" "$W/C"
git clone -q "$ORIGIN" "$W/H"

echo "== (2) concurrent pushes to two different branches"
git -C "$W/A" switch -qc agent-a
git -C "$W/B" switch -qc agent-b
for i in 1 2; do commit_file "$W/A" src/a.txt "agent-a $i"; commit_file "$W/B" src/b.txt "agent-b $i"; done
curl -s "http://127.0.0.1:$P_MAIN/_test/barrier?n=2&ms=10000" > /dev/null
t=$(date +%s%N)
(set +e; git -C "$W/A" push -q origin agent-a > "$RUN/p2a.out" 2>&1; echo $? > "$RUN/p2a.rc") &
J1=$!
(set +e; git -C "$W/B" push -q origin agent-b > "$RUN/p2b.out" 2>&1; echo $? > "$RUN/p2b.rc") &
J2=$!
wait $J1 $J2
observe two_branch_wall "$(ms_since "$t") ms for both pushes"
cat "$RUN/p2a.out" "$RUN/p2b.out" | indent
jlog $P_MAIN demo 'pushes.slice(-2).map(p => `${p.commands[0].ref} ok=${p.results[0].ok} gate_released=${p.barrierReleasedAt} cas_at=${p.casAt}`).join("\n")' | indent
check two_branch_both_ok "$(cat "$RUN/p2a.rc")$(cat "$RUN/p2b.rc")" 00
check two_branch_server_refs "$(git ls-remote "$ORIGIN" agent-a agent-b | wc -l)" 2

echo "== (3) two pushes racing on the same branch (trunk, advertised)"
git -C "$W/A" switch -q main
git -C "$W/B" switch -q main
commit_file "$W/A" src/race-a.txt "race from A"
commit_file "$W/B" src/race-b.txt "race from B"
git -C "$W/H" switch -qc agent-h
commit_file "$W/H" src/h.txt "agent-h 1"
curl -s "http://127.0.0.1:$P_MAIN/_test/barrier?n=3&ms=10000" > /dev/null
(set +e; git -C "$W/A" push origin main > "$RUN/p3a.out" 2>&1; echo $? > "$RUN/p3a.rc") &
J1=$!
(set +e; git -C "$W/B" push origin main > "$RUN/p3b.out" 2>&1; echo $? > "$RUN/p3b.rc") &
J2=$!
(set +e; git -C "$W/H" push origin agent-h > "$RUN/p3h.out" 2>&1; echo $? > "$RUN/p3h.rc") &
J3=$!
wait $J1 $J2 $J3
echo "  A:"; indent < "$RUN/p3a.out"
echo "  B:"; indent < "$RUN/p3b.out"
echo "  H (unrelated branch, same barrier):"; indent < "$RUN/p3h.out"
jlog $P_MAIN demo 'pushes.slice(-3).map(p => `${p.commands[0].ref} ok=${p.results[0].ok} gate_released=${p.barrierReleasedAt} cas_at=${p.casAt}`).join("\n")' | indent
check race_bystander_branch_ok "$(cat "$RUN/p3h.rc")" 0
rc="$(cat "$RUN/p3a.rc")$(cat "$RUN/p3b.rc")"
check race_trunk_exactly_one_wins "$(echo "$rc" | grep -o 0 | wc -l)" 1
check race_trunk_loser_reason "$(cat "$RUN/p3a.out" "$RUN/p3b.out" | grep 'remote rejected' | grep -c 'non-fast-forward')" 1
LOSER=A; [ "${rc:0:1}" = 0 ] && LOSER=B
git -C "$W/$LOSER" pull -q --rebase origin main
check race_trunk_loser_recovers "$(git -C "$W/$LOSER" push -q origin main > /dev/null 2>&1 && echo ok || echo failed)" ok
git -C "$W/A" pull -q --rebase origin main
git -C "$W/B" pull -q --rebase origin main

echo "== (3b) same race on a non-trunk branch (not advertised on push)"
git -C "$W/A" switch -qc shared
commit_file "$W/A" src/shared.txt "shared base"
git -C "$W/A" push -q origin shared
git -C "$W/B" fetch -q origin
git -C "$W/B" switch -qc shared origin/shared
commit_file "$W/A" src/shared.txt "shared from A"
commit_file "$W/B" src/shared.txt "shared from B"
curl -s "http://127.0.0.1:$P_MAIN/_test/barrier?n=2&ms=10000" > /dev/null
(set +e; git -C "$W/A" push origin shared > "$RUN/p3c.out" 2>&1; echo $? > "$RUN/p3c.rc") &
J1=$!
(set +e; git -C "$W/B" push origin shared > "$RUN/p3d.out" 2>&1; echo $? > "$RUN/p3d.rc") &
J2=$!
wait $J1 $J2
echo "  A:"; indent < "$RUN/p3c.out"
echo "  B:"; indent < "$RUN/p3d.out"
rc="$(cat "$RUN/p3c.rc")$(cat "$RUN/p3d.rc")"
check race_branch_exactly_one_wins "$(echo "$rc" | grep -o 0 | wc -l)" 1
check race_branch_loser_reason "$(cat "$RUN/p3c.out" "$RUN/p3d.out" | grep 'remote rejected' | grep -c 'non-fast-forward')" 1
observe orphan_packs_after_races "$(jstate $P_MAIN demo 'state.packs.filter(p => !state.versions.some(v => v.pack_id === p.id)).length') stored packs referenced by no ref version"

echo "== (4) fetch after several pushes"
git -C "$W/A" switch -q main
git -C "$W/A" pull -q --rebase origin main
for i in 1 2 3; do
  for j in $(seq 1 $i); do commit_file "$W/A" "src/main-$i.txt" "main push $i commit $j"; done
  git -C "$W/A" push -q origin main
done
git -C "$W/A" switch -q agent-a
commit_file "$W/A" src/a.txt "agent-a 3"
git -C "$W/A" push -q origin agent-a
git -C "$W/A" switch -q main
git -C "$W/A" merge -q --no-edit agent-a
git -C "$W/A" push -q origin main
observe pushes_since_clone_c "$(jlog $P_MAIN demo 'pushes.filter(p => p.results.some(r => r.ok)).length - 1') accepted pushes since C cloned"
t=$(date +%s%N)
git -C "$W/C" fetch origin 2>&1 | indent
FETCH_MS=$(ms_since "$t")
FETCH=$(jlog $P_MAIN demo 'fetches.at(-1)')
SENT=$(jlog $P_MAIN demo 'log.filter(e => e.kind === "sent").at(-1)')
WANTS=$(echo "$FETCH" | node logq.mjs 'log.wantList.join(" ")')
HAVES=$(echo "$FETCH" | node logq.mjs 'log.haveList.join(" ")')
git clone -q --mirror "$ORIGIN" "$W/fresh.git"
git -C "$W/fresh.git" repack -adfq
fresh() { { for w in $1; do echo "$w"; done; for h in $2; do echo "^$h"; done; } | git -C "$W/fresh.git" pack-objects --revs --stdout --delta-base-offset ${3:-} -q | wc -c; }
fresh_objs() { git -C "$W/fresh.git" rev-list --objects $1 --not $2 | wc -l; }
summary() { echo "$1" | node logq.mjs '`${log.packs} stored packs (${log.storedBytes} B, ${log.objects} objects, ${log.duplicatesDropped} duplicates dropped, ${log.versionsWalked} ref versions walked)`'; }
observe fetch_stored_packs "$FETCH_MS ms wall, $(summary "$FETCH"), sent $(echo "$SENT" | node logq.mjs 'log.objects') objects in $(echo "$SENT" | node logq.mjs 'log.bytes') B"
observe fetch_fresh_repack "$(fresh_objs "$WANTS" "$HAVES") objects, $(fresh "$WANTS" "$HAVES" --thin) bytes thin, $(fresh "$WANTS" "$HAVES") bytes non-thin"
for ref in main agent-a; do
  check "fetch_ref_$ref" "$(git -C "$W/C" rev-parse "origin/$ref")" "$(git ls-remote "$ORIGIN" "refs/heads/$ref" | cut -c1-40)"
done
check fetch_fsck "$(git -C "$W/C" fsck --full > /dev/null 2>&1 && echo clean || echo errors)" clean
t=$(date +%s%N)
git clone -q "$ORIGIN" "$W/D" 2>&1 | indent
CLONE_MS=$(ms_since "$t")
CL=$(jlog $P_MAIN demo 'fetches.at(-1)')
CLS=$(jlog $P_MAIN demo 'log.filter(e => e.kind === "sent").at(-1)')
ALLW=$(echo "$CL" | node logq.mjs 'log.wantList.join(" ")')
observe clone_after_pushes "$CLONE_MS ms wall, $(summary "$CL"), sent $(echo "$CLS" | node logq.mjs 'log.objects') objects in $(echo "$CLS" | node logq.mjs 'log.bytes') B"
observe clone_fresh_repack "$(fresh_objs "$ALLW" "") objects, $(fresh "$ALLW" "") bytes"
check clone_after_pushes_fsck "$(git -C "$W/D" fsck --full > /dev/null 2>&1 && echo clean || echo errors)" clean
check clone_after_pushes_tree "$(git -C "$W/D" rev-parse 'HEAD^{tree}')" "$(git -C "$W/A" rev-parse 'HEAD^{tree}')"
observe repo_storage "$(jstate $P_MAIN demo 'state.packs.length') packs, $(jstate $P_MAIN demo 'state.packs.reduce((n,p)=>n+p.bytes,0)') pack bytes, SQLite file $(jstate $P_MAIN demo 'state.dbBytes') bytes, $(jstate $P_MAIN demo 'state.commits') commits indexed"

echo "== (5) --force-with-lease on trunk"
git -C "$W/A" pull -q --rebase origin main
git -C "$W/B" switch -q main
git -C "$W/B" pull -q --rebase origin main
git -C "$W/A" commit -q --amend -m "rewritten by A (lease ok)"
git -C "$W/A" push --force-with-lease origin main 2>&1 | indent
check lease_ok_forced_update "$(git ls-remote "$ORIGIN" refs/heads/main | cut -c1-40)" "$(git -C "$W/A" rev-parse main)"
git -C "$W/B" commit -q --amend -m "rewritten by B (stale lease)"
set +e; git -C "$W/B" push --force-with-lease origin main > "$RUN/p5b.out" 2>&1; set -e
indent < "$RUN/p5b.out"
check lease_stale_rejected_by_client "$(grep -c 'stale info' "$RUN/p5b.out")" 1
git -C "$W/B" fetch -q origin && git -C "$W/B" reset -q --hard origin/main
git -C "$W/A" fetch -q origin
git -C "$W/A" commit -q --amend -m "rewritten again by A (lease races)"
curl -s "http://127.0.0.1:$P_MAIN/_test/stall?ms=2000" > /dev/null
(set +e; git -C "$W/A" push --force-with-lease origin main > "$RUN/p5c.out" 2>&1; echo $? > "$RUN/p5c.rc") &
J1=$!
sleep 0.7
commit_file "$W/B" src/race.txt "B lands while A's lease push is in flight"
git -C "$W/B" push -q origin main
wait $J1
indent < "$RUN/p5c.out"
check lease_toctou_rejected_by_server_cas "$(cat "$RUN/p5c.rc") $(grep -c 'remote rejected' "$RUN/p5c.out")" "1 1"
check lease_toctou_b_kept "$(git ls-remote "$ORIGIN" refs/heads/main | cut -c1-40)" "$(git -C "$W/B" rev-parse main)"

echo "== trunk-only vs all-refs advertisement on push"
up all $P_ALL lean all sqlite
for mode in main all; do
  port=$P_MAIN; [ $mode = all ] && port=$P_ALL
  url=http://127.0.0.1:$port/adv.git
  git clone -q "$W/seed.git" "$W/adv-$mode"
  git -C "$W/adv-$mode" remote add srv "$url"
  git -C "$W/adv-$mode" push -q srv main
  git -C "$W/adv-$mode" switch -qc feat
  for i in 1 2 3; do commit_file "$W/adv-$mode" "src/feat-$i.txt" "feat $i"; git -C "$W/adv-$mode" push -q srv feat; done
  sizes=$(jlog $port adv 'pushes.slice(1).map(p => p.packBytes + "B/" + p.packObjects + "obj").join(", ")')
  label=$mode; [ $mode = main ] && label=trunk-only
  observe "branch_push_packs_$label" "$sizes"
  git -C "$W/adv-$mode" commit -q --amend -m "feat 3 amended"
  set +e; git -C "$W/adv-$mode" push --force-with-lease srv feat > "$RUN/lease-$mode.out" 2>&1; set -e
  observe "branch_force_with_lease_$label" "$(grep -E 'feat -> feat|stale info|rejected' "$RUN/lease-$mode.out" | head -1 | sed 's/^ *//')"
  set +e; git -C "$W/adv-$mode" push srv :feat > "$RUN/del-$mode.out" 2>&1; set -e
  observe "branch_delete_$label" "$(grep -E 'deleted|error|rejected' "$RUN/del-$mode.out" | head -1 | sed 's/^ *//')"
done
down all

echo "== restart: workerd process restarted, repo still served"
down main
up main $P_MAIN lean trunk sqlite keep
git clone -q "$ORIGIN" "$W/E"
check restart_clone_tree "$(git -C "$W/E" rev-parse 'HEAD^{tree}')" "$(git -C "$W/B" rev-parse 'HEAD^{tree}')"
down main

echo "== blob store variant: workerd disk service instead of DO SQLite chunks"
up disk $P_DISK lean trunk disk
git clone -q "$W/seed.git" "$W/F"
t=$(date +%s%N)
git -C "$W/F" push -q "http://127.0.0.1:$P_DISK/demo.git" main
observe disk_push_initial "$(ms_since "$t") ms wall, files in packdir: $(ls "$RUN/disk/data/packs" | wc -l), SQLite file $(jstate $P_DISK demo 'state.dbBytes') bytes"
t=$(date +%s%N)
git clone -q "http://127.0.0.1:$P_DISK/demo.git" "$W/G"
observe disk_clone_initial "$(ms_since "$t") ms wall"
check disk_clone_tree "$(git -C "$W/G" rev-parse 'HEAD^{tree}')" "$(git -C "$W/F" rev-parse 'HEAD^{tree}')"
down disk

echo "== indexer bakeoff (CPU and peak RSS of a fresh workerd per variant, 3 runs each)"
echo main | git -C "$W/seed.git" pack-objects --revs --stdout --delta-base-offset -q > "$W/seed.pack"
git init -q --bare "$W/big.git"
node gen-repo.mjs 1500 1500 2 | git -C "$W/big.git" fast-import --quiet
echo main | git -C "$W/big.git" pack-objects --revs --stdout --delta-base-offset -q > "$W/big.pack"
for r in seed big; do
  observe "inflated_${r}" "$(wc -c < "$W/$r.pack") B pack inflates to $(git -C "$W/$r.git" cat-file --batch-all-objects --batch-check='%(objectsize)' | awk '{s+=$1} END {print s}') B of objects"
done
git -C "$W/A" rev-list --objects -n 3 HEAD --not HEAD~3 | git -C "$W/A" pack-objects --stdout --delta-base-offset -q > "$W/small.pack"
HZ=$(getconf CLK_TCK)
for pack in small seed big; do
  for ix in none native lean hand isogit gix-idx gix; do
    up bench $P_BENCH "$ix" trunk sqlite > /dev/null
    base=$(peak_rss_kb bench)
    c0=$(cpu_ticks bench)
    out=$(curl -s --max-time 300 --data-binary @"$W/$pack.pack" "http://127.0.0.1:$P_BENCH/_bench?indexer=$ix&n=3")
    c1=$(cpu_ticks bench)
    observe "index_${pack}_$ix" "$(wc -c < "$W/$pack.pack") B pack, $(( (c1 - c0) * 1000 / HZ / 3 )) ms CPU/run, peak RSS $(( $(peak_rss_kb bench) / 1024 )) MB (idle $(( base / 1024 )) MB), $out"
    down bench
  done
done

if [ ${#FAILS[@]} -eq 0 ]; then
  echo "VERDICT: PASS stock git clone/fetch/push/force-with-lease work against a Worker+RepoDO with packs as immutable blobs and per-ref CAS; risk is push-time indexing memory"
else
  echo "VERDICT: FAIL ${FAILS[*]}"
fi
