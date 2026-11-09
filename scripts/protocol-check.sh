#!/usr/bin/env bash
# Fails on drift between the Rust protocol crate and the committed TypeScript, and on any
# disagreement between the Rust and TS parsers over packages/protocol/fixtures.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
proto=packages/protocol
gen=$proto/ts/src/generated
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

scripts/protocol-gen.sh "$tmp/gen" 2>/dev/null
drift=0
for f in $( (cd "$tmp/gen" && ls; cd "$root/$gen" && ls) | sort -u); do
  if ! cmp -s "$tmp/gen/$f" "$gen/$f"; then
    echo "DRIFT $gen/$f"
    drift=1
  fi
done
[ "$drift" = 0 ] || exit 1
echo "OK protocol: generated TS matches Rust"

cargo build -q --locked -p alethio-protocol --bins
mapfile -t fixtures < <(find "$proto/fixtures/valid" "$proto/fixtures/invalid" -name '*.json' | sort)
target/debug/parse-corpus "${fixtures[@]}" >"$tmp/rust.jsonl"
node "$proto/ts/test/parse-corpus.ts" "${fixtures[@]}" >"$tmp/ts.jsonl"
target/debug/list-variants >"$tmp/rust-variants.txt"
node --input-type=module -e "import { VARIANTS } from '$root/$proto/ts/src/parse.ts'; console.log(VARIANTS.join('\n'))" >"$tmp/ts-variants.txt"
node scripts/protocol-compare.mjs "$tmp/rust.jsonl" "$tmp/ts.jsonl" "$tmp/rust-variants.txt" "$tmp/ts-variants.txt"
target/debug/jcs-check "$proto/fixtures/replication/log.json" >"$tmp/jcs.json"
node scripts/protocol-m4.mjs "$tmp/rust.jsonl" "$tmp/ts.jsonl" "$tmp/jcs.json" "$proto/fixtures/replication/log.json"

# M5.1: the summary with the fixtures new since M5, and every M5 valid fixture parsed again.
m5=b9a464a
git cat-file -e "$m5^{commit}" 2>/dev/null || { echo "FAIL compat: commit $m5 (M5) is not in this clone; fetch it"; exit 1; }
mkdir -p "$tmp/m5"
git archive "$m5" "$proto/fixtures/valid" | tar -x -C "$tmp/m5"
mapfile -t m5_fixtures < <(find "$tmp/m5" -name '*.json' | sort)
target/debug/parse-corpus "${m5_fixtures[@]}" >"$tmp/m5-rust.jsonl"
node "$proto/ts/test/parse-corpus.ts" "${m5_fixtures[@]}" >"$tmp/m5-ts.jsonl"
comm -13 <(git ls-tree -r --name-only "$m5" "$proto/fixtures/valid" "$proto/fixtures/invalid" | sort) <(printf '%s\n' "${fixtures[@]}" | sort) | sed "s#^$proto/fixtures/##" >"$tmp/new.txt"
node scripts/protocol-compat.mjs "$tmp/rust.jsonl" "$tmp/ts.jsonl" "$tmp/m5-rust.jsonl" "$tmp/m5-ts.jsonl" "$gen" "$tmp/new.txt"

brands_file=$proto/ts/test/brands.check.ts
expected=$(grep -c '@ts-expect-error' "$brands_file")
(cd "$proto/ts" && node_modules/.bin/tsc -p tsconfig.json)
echo "OK brands: $expected @ts-expect-error assignments rejected by tsc"

if [ -f apps/control-plane/package.json ]; then
  (cd apps/control-plane && node --input-type=module -e "const p = await import('@alethio/protocol'); if (typeof p.parseEvent !== 'function') process.exit(1)")
  echo "OK import: apps/control-plane imported @alethio/protocol under node"
else
  node --test --test-reporter=dot "$proto/ts/test/import.test.ts" >/dev/null
  echo "OK import: @alethio/protocol imported by package name under node --test (self-reference; apps/control-plane not built yet)"
fi
