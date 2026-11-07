#!/usr/bin/env bash
# The only way a macOS run of the desktop workflow is triggered (docs/M5-PLAN.md §5). It applies the
# two budget limits in scripts/e2e/tools.json (ci.runs_max runs of desktop.yml on the repository, any
# event, any branch, re-run attempts included; 2,000 billed macOS minutes, counting this run's worst case),
# runs the local gates, force-pushes one commit to refs/heads/wip/m5 and nowhere else, follows the run
# to its end, downloads its artifacts and logs into .probe/m5/ci/<id>/, and prints
#   CI_RUN <k>/<runs_max> id=<id> sha=<sha> billed=<m>/2000 conclusion=<c>
# It never re-runs a run, never opens a pull request, and never pushes another ref.
#
#   scripts/ci-mac.sh                 push HEAD; the tree must be clean and HEAD carry a CI-Arches trailer
#   scripts/ci-mac.sh --snapshot A    push a snapshot commit of the working tree (child of HEAD, no local
#                                     ref moves) with the trailer `CI-Arches: A` (arm64 or both)
#   scripts/ci-mac.sh --probe [--parts a,b]
#                                     P0's macOS half: a snapshot with scripts/probe/m5/desktop-probe.yml
#                                     as .github/workflows/desktop.yml, arm64 only; --parts (a
#                                     `CI-Probe-Parts` trailer) reruns only those parts of macos.mjs
#   scripts/ci-mac.sh --budget        print CI_BUDGET and exit
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
tools=scripts/e2e/tools.json
jq_tools() { node -e 'const t=require(process.argv[1]); console.log(eval("t."+process.argv[2]))' "$root/$tools" "$1"; }
RUNS_MAX=$(jq_tools ci.runs_max)
BILLED_MAX=$(jq_tools ci.billed_minutes_max)
MULT=$(jq_tools ci.macos_multiplier)
BRANCH=wip/m5
WORKFLOW=.github/workflows/desktop.yml
repo=$(git remote get-url origin | sed -E 's#^(https://github.com/|git@github.com:)##; s#\.git$##')

mode="head"
arches=
parts=
case "${1:-}" in
  "") ;;
  --snapshot) mode=snapshot; arches=${2:?--snapshot needs arm64 or both} ;;
  --probe) mode=probe; arches=arm64; [ "${2:-}" = --parts ] && parts=${3:?--parts needs a list} ;;
  --budget) mode=budget ;;
  *) echo "usage: scripts/ci-mac.sh [--snapshot arm64|both | --probe | --budget]" >&2; exit 2 ;;
esac
[ -z "$arches" ] || [ "$arches" = arm64 ] || [ "$arches" = both ] || { echo "REFUSED CI-Arches must be arm64 or both" >&2; exit 2; }

# Billed minutes of one run: each macOS job rounded up to the minute, times the multiplier. The
# timing endpoint answers 0 ms for every job on this repository (P0 row M1), so the larger of its
# figure and the jobs' own wall times (started_at to completed_at, skipped jobs excluded) counts.
billed_of() {
  local id=$1 t j
  t=$(gh api "repos/$repo/actions/runs/$id/timing" --jq '[.billable.MACOS.job_runs[]?.duration_ms] | map(((. + 59999) / 60000 | floor)) | add // 0' 2>/dev/null || echo 0)
  j=$(gh api "repos/$repo/actions/runs/$id/jobs?filter=all&per_page=100" --jq '[.jobs[] | select(any(.labels[]; startswith("macos"))) | select(.conclusion != "skipped" and .started_at and .completed_at) | ((.completed_at | fromdate) - (.started_at | fromdate)) | if . < 0 then 0 else . end] | map(((. + 59) / 60 | floor)) | add // 0' 2>/dev/null || echo 0)
  if [ "$j" -gt "$t" ]; then echo "$((j * MULT)) jobs"; else echo "$((t * MULT)) timing"; fi
}

# Every run of the workflow on the repository: "<id> <attempt>" lines.
runs_of_workflow() {
  gh api --paginate "repos/$repo/actions/runs?per_page=100" --jq ".workflow_runs[] | select(.path == \"$WORKFLOW\") | \"\(.id) \(.run_attempt)\""
}

budget() {
  used_runs=0
  used_billed=0
  while read -r id attempt; do
    [ -n "$id" ] || continue
    used_runs=$((used_runs + attempt))
    read -r b _ < <(billed_of "$id")
    used_billed=$((used_billed + b))
  done < <(runs_of_workflow)
  echo "CI_BUDGET runs=$used_runs/$RUNS_MAX billed=$used_billed/$BILLED_MAX"
}

budget
[ "$mode" = budget ] && exit 0

if [ "$mode" = head ]; then
  [ -z "$(git status --porcelain)" ] || { echo "REFUSED the working tree is not clean (use --snapshot)" >&2; exit 1; }
  arches=$(git log -1 --format='%(trailers:key=CI-Arches,valueonly)' | tr -d '[:space:]')
  [ "$arches" = arm64 ] || [ "$arches" = both ] || { echo "REFUSED HEAD has no CI-Arches: arm64|both trailer" >&2; exit 1; }
fi
# The run's worst case: its macOS jobs at their own timeouts (the Intel job's is longer).
worst=$(node scripts/check-workflow.mjs --worst "$arches" "$WORKFLOW")
[ "$used_runs" -lt "$RUNS_MAX" ] || { echo "REFUSED $used_runs of $RUNS_MAX macOS runs used" >&2; exit 1; }
[ $((used_billed + worst)) -le "$BILLED_MAX" ] || { echo "REFUSED billed $used_billed + worst case $worst > $BILLED_MAX" >&2; exit 1; }

# The commit to push.
if [ "$mode" = head ]; then
  sha=$(git rev-parse HEAD)
  wf_src=$WORKFLOW
else
  idx=$(mktemp)
  trap 'rm -f "$idx"' EXIT
  GIT_INDEX_FILE=$idx git read-tree HEAD
  GIT_INDEX_FILE=$idx git add -A -- . ':(exclude)spikes'
  if [ "$mode" = probe ]; then
    blob=$(git hash-object -w scripts/probe/m5/desktop-probe.yml)
    GIT_INDEX_FILE=$idx git update-index --add --cacheinfo "100644,$blob,$WORKFLOW"
    wf_src=scripts/probe/m5/desktop-probe.yml
  else
    wf_src=$WORKFLOW
  fi
  tree=$(GIT_INDEX_FILE=$idx git write-tree)
  changed=$(git diff --name-only HEAD "$tree" | grep -v "^$WORKFLOW\$" || true)
  if [ -n "$changed" ]; then
    lits=()
    [ -n "${OPENROUTER_API_KEY:-}" ] && lits=(--literal "$OPENROUTER_API_KEY")
    # shellcheck disable=SC2086
    scripts/secret-scan.sh "${lits[@]+"${lits[@]}"}" $changed > /dev/null || { echo "REFUSED secret-scan found something in the snapshot" >&2; exit 1; }
  fi
  if git diff --name-only HEAD "$tree" | grep -qE '^(spikes/|\.probe/|\.e2e/|target/)|node_modules/'; then
    echo "REFUSED the snapshot holds a path that is never pushed" >&2
    exit 1
  fi
  trailers="CI-Arches: $arches"
  [ -n "$parts" ] && trailers="$trailers
CI-Probe-Parts: $parts"
  sha=$(git commit-tree "$tree" -p HEAD -m "CI snapshot of $(git rev-parse --short HEAD) plus the working tree ($mode)" -m "$trailers")
fi

# Local gates.
node scripts/check-workflow.mjs "$wf_src"
if [ "$mode" != probe ]; then
  while IFS= read -r gate; do
    [ -n "$gate" ] || continue
    echo "GATE $gate"
    bash -c "$gate" || { echo "REFUSED gate failed: $gate" >&2; exit 1; }
  done < <(node -e 'for (const g of require(process.argv[1]).ci.gates ?? []) console.log(g)' "$root/$tools")
fi

git push -f origin "$sha:refs/heads/$BRANCH"

id=
for _ in $(seq 1 60); do
  id=$(gh api "repos/$repo/actions/runs?head_sha=$sha&per_page=5" --jq ".workflow_runs[] | select(.path == \"$WORKFLOW\") | .id" | head -1)
  [ -n "$id" ] && break
  sleep 5
done
[ -n "$id" ] || { echo "CI_RUN none sha=$sha: no run started within 300 s" >&2; exit 1; }
out=.probe/m5/ci/$id
mkdir -p "$out"
echo "CI_WATCH id=$id sha=$sha https://github.com/$repo/actions/runs/$id"
status=
while :; do
  read -r status conclusion < <(gh run view "$id" -R "$repo" --json status,conclusion --jq '"\(.status) \(.conclusion)"')
  [ "$status" = completed ] && break
  sleep 60
done
gh run view "$id" -R "$repo" --log > "$out/run.log" 2>&1 || true
[ "$conclusion" = success ] || gh run view "$id" -R "$repo" --log-failed > "$out/failed.log" 2>&1 || true
gh run download "$id" -R "$repo" -D "$out" > /dev/null 2>&1 || echo "NOTE no artifacts downloaded for $id"
if [ "$conclusion" != success ] && grep -qiE 'spending limit|recent account payments|billing' "$out/run.log" "$out/failed.log" 2>/dev/null; then
  conclusion="BLOCKED_billing"
fi
read -r this_billed source < <(billed_of "$id")
attempts=0
while read -r rid attempt; do [ -n "$rid" ] && attempts=$((attempts + attempt)); done < <(runs_of_workflow)
total=$((used_billed + this_billed))
echo "$id $sha $this_billed $source $conclusion" >> .probe/m5/ci/ledger.tsv
echo "CI_RUN $attempts/$RUNS_MAX id=$id sha=$sha billed=$total/$BILLED_MAX conclusion=$conclusion (this run $this_billed, from $source)"
if [ "$mode" = probe ]; then
  line=$(grep -ao 'PROBE_M5_MAC .*' "$out/run.log" | tail -1 || true)
  echo "${line:-PROBE_M5_MAC missing} billed=$this_billed"
  if [ -f scripts/probe/m5-probe.mjs ]; then node scripts/probe/m5-probe.mjs --doc --mac "$out" || true; fi
fi
[ "$conclusion" = success ]
