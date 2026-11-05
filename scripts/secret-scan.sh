#!/usr/bin/env bash
# Scans files for secrets: an e2e sentinel key, provider-style keys, Alethio session tokens,
# long bearer values, and any literal passed with --literal. Prints each finding by file only,
# never the matched value.
#
#   scripts/secret-scan.sh [--literal <s>]... <path>...   files and directories, recursively
#   scripts/secret-scan.sh --cached                        the staged version of every staged file
#   scripts/secret-scan.sh --self-test                     plants one of each and expects to find them
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
patterns=('sentinel-[0-9a-f]{16}' 'sk-[A-Za-z0-9]{20,}' 'alt_[A-Za-z0-9_-]{43}' 'Bearer [A-Za-z0-9._-]{40,}')
literals=()
paths=()
mode=paths
while [ $# -gt 0 ]; do
  case $1 in
    --literal) literals+=("$2"); shift 2 ;;
    --cached) mode=cached; shift ;;
    --self-test) mode=self; shift ;;
    *) paths+=("$1"); shift ;;
  esac
done

findings=0
files=0
# Scans the file $2, reported as $1; prints one line per pattern or literal found.
report() {
  local name=$1 src=$2 hits=() i=0
  files=$((files + 1))
  for p in "${patterns[@]}"; do
    grep -qaE -- "$p" "$src" && hits+=("pattern ${p%%[*}")
  done
  for l in "${literals[@]+"${literals[@]}"}"; do
    i=$((i + 1))
    [ -n "$l" ] && grep -qaF -- "$l" "$src" && hits+=("literal #$i")
  done
  for h in "${hits[@]+"${hits[@]}"}"; do
    echo "FOUND $name: $h"
    findings=$((findings + 1))
  done
  return 0
}

case $mode in
  self)
    dir=$(mktemp -d)
    trap 'rm -rf "$dir"' EXIT
    echo "key=sentinel-$(printf '%016x' 81985529216486895)" >"$dir/a"
    echo "OPENAI=sk-$(printf 'K%.0s' {1..24})" >"$dir/b"
    echo "tok=alt_$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=' | head -c 43)" >"$dir/c"
    echo "Authorization: Bearer $(head -c 40 /dev/urandom | base64 | tr -d '+/=' | head -c 48)" >"$dir/d"
    echo "node token: tok_planted_literal" >"$dir/e"
    echo "nothing here, sk-short alt_ Bearer x" >"$dir/f"
    out=$("$0" --literal tok_planted_literal "$dir" || true)
    found=$(grep -c '^FOUND' <<<"$out" || true)
    clean=$(grep -c "^FOUND $dir/f" <<<"$out" || true)
    if [ "$found" = 5 ] && [ "$clean" = 0 ]; then
      echo "OK secret-scan: self-test found 5/5 planted"
      exit 0
    fi
    echo "FAIL secret-scan: self-test found $found/5 planted, $clean in the clean file"
    exit 1
    ;;
  cached)
    cd "$root"
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      tmp=$(mktemp)
      git show ":$f" >"$tmp" 2>/dev/null || true
      report "$f" "$tmp"
      rm -f "$tmp"
    done < <(git diff --cached --name-only --diff-filter=ACMR)
    ;;
  paths)
    while IFS= read -r -d '' f; do
      report "$f" "$f"
    done < <(find "${paths[@]}" -type f -print0 2>/dev/null)
    ;;
esac

if [ "$findings" -gt 0 ]; then
  echo "FAIL secret-scan: $findings findings in $files files"
  exit 1
fi
echo "OK secret-scan: 0 findings in $files files"
