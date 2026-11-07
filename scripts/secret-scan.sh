#!/usr/bin/env bash
# Scans files for secrets: an e2e sentinel key, provider-style keys, Alethio session tokens,
# long bearer values, and any literal passed with --literal. Prints each finding by file only,
# never the matched value. In an executable or library (ELF or Mach-O) only the literals are
# checked: its string table runs identifiers together into token-shaped text that the patterns
# match. A core dump is process memory, where a token is a token, so it gets the patterns too.
#
#   scripts/secret-scan.sh [--literal <s>]... <path>...   files and directories, recursively; a path
#                                                          that does not exist (or vanishes mid-scan) is skipped silently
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
# ELF: e_type (bytes 16-17, in the byte order EI_DATA names) 4 is a core. Mach-O: filetype
# (bytes 12-15) MH_CORE is 4.
executable() {
  local h
  h=$(od -An -tx1 -N20 "$1" 2>/dev/null | tr -d ' \n')
  case ${h:0:8} in
    7f454c46)
      local core=0400
      [ "${h:10:2}" = 02 ] && core=0004
      [ "${h:32:4}" != "$core" ]
      ;;
    cffaedfe | cefaedfe) [ "${h:24:8}" != 04000000 ] ;;
    feedfacf | feedface) [ "${h:24:8}" != 00000004 ] ;;
    cafebabe) return 0 ;;
    *) return 1 ;;
  esac
}
# Scans the file $2, reported as $1; prints one line per pattern or literal found.
report() {
  local name=$1 src=$2 hits=() i=0
  [ -f "$src" ] || return 0
  files=$((files + 1))
  if ! executable "$src"; then
    for p in "${patterns[@]}"; do
      grep -sqaE -- "$p" "$src" && hits+=("pattern ${p%%[*}")
    done
  fi
  for l in "${literals[@]+"${literals[@]}"}"; do
    i=$((i + 1))
    [ -n "$l" ] && grep -sqaF -- "$l" "$src" && hits+=("literal #$i")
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
    printf '\177ELF\002\001Bearer --amendinvalidrenameddeleted.tar.gzdroppedremovedtabular\000' >"$dir/g"
    printf '\177ELF\002\001const token = "tok_planted_literal"\000' >"$dir/h"
    { printf '\177ELF\002\001\001\000\000\000\000\000\000\000\000\000\004\000\076\000'; echo "Authorization: Bearer $(head -c 40 /dev/urandom | base64 | tr -d '+/=' | head -c 48)"; } >"$dir/core"
    { printf '\317\372\355\376\007\000\000\001\003\000\000\000\004\000\000\000'; echo "key=sentinel-$(printf '%016x' 81985529216486895)"; } >"$dir/core.macho"
    out=$("$0" --literal tok_planted_literal "$dir" || true)
    found=$(grep -c '^FOUND' <<<"$out" || true)
    clean=$(grep -c -E "^FOUND $dir/(f|g)" <<<"$out" || true)
    cores=$(grep -c -E "^FOUND $dir/core(\.macho)?: pattern" <<<"$out" || true)
    if [ "$found" != 8 ] || [ "$clean" != 0 ] || [ "$cores" != 2 ]; then
      echo "FAIL secret-scan: self-test found $found/8 planted ($cores/2 in core dumps), $clean in the clean files"
      exit 1
    fi
    echo "OK secret-scan: self-test found 8/8 planted (one a literal in an executable, a pattern in an ELF and a Mach-O core dump), none in a text file or an executable's string table"
    err=$("$0" "$dir/missing-file" "$dir/missing-dir/x" "$dir/f" 2>&1 >/dev/null) && out=ok || out=fail
    if [ "$out" = ok ] && [ -z "$err" ]; then
      echo "OK missing paths: skipped, no stderr"
      exit 0
    fi
    echo "FAIL missing paths: exit $out, stderr: ${err:0:200}"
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
    existing=()
    for p in "${paths[@]+"${paths[@]}"}"; do
      [ -e "$p" ] && existing+=("$p")
    done
    [ ${#existing[@]} -gt 0 ] || { echo "OK secret-scan: 0 findings in 0 files"; exit 0; }
    while IFS= read -r -d '' f; do
      report "$f" "$f"
    done < <(find "${existing[@]}" -type f -print0 2>/dev/null)
    ;;
esac

if [ "$findings" -gt 0 ]; then
  echo "FAIL secret-scan: $findings findings in $files files"
  exit 1
fi
echo "OK secret-scan: 0 findings in $files files"
