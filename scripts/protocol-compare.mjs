// Compares the Rust and TS parsers over the fixture corpus.
// Usage: protocol-compare.mjs <rust.jsonl> <ts.jsonl> <rust-variants.txt> <ts-variants.txt>
import { readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const [rustOut, tsOut, rustVariantsFile, tsVariantsFile] = process.argv.slice(2);
const lines = (f) => readFileSync(f, 'utf8').split('\n').filter(Boolean);
const byFile = (f) => new Map(lines(f).map((l) => JSON.parse(l)).map((r) => [r.file, r]));
const canon = (v) =>
  Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

let failed = false;
const bad = (line) => {
  failed = true;
  console.log(line);
};

const rustVariants = lines(rustVariantsFile);
const tsVariants = lines(tsVariantsFile);
if (!same(rustVariants, tsVariants)) bad(`DISAGREE variants rust=[${rustVariants}] ts=[${tsVariants}]`);

const rust = byFile(rustOut);
const ts = byFile(tsOut);
const coverage = new Map(rustVariants.map((v) => [v, { valid: 0, invalid: 0 }]));
let nValid = 0;
let nInvalid = 0;
for (const [file, r] of rust) {
  const t = ts.get(file);
  const variant = basename(dirname(file));
  const kind = basename(dirname(dirname(file)));
  const show = (x) => (x.ok ? `ok ${x.variant}` : `${x.code} (${x.message})`);
  if (!t) {
    bad(`MISSING ts ${file}`);
    continue;
  }
  if (!coverage.has(variant)) bad(`UNKNOWN_VARIANT ${file}`);
  else coverage.get(variant)[kind]++;
  if (r.ok !== t.ok || (r.ok ? r.variant !== t.variant || !same(r.value, t.value) : r.code !== t.code)) {
    bad(`DISAGREE ${file} rust=${show(r)} ts=${show(t)}`);
    if (r.ok && t.ok) bad(`  rust=${JSON.stringify(canon(r.value)).slice(0, 400)}\n  ts  =${JSON.stringify(canon(t.value)).slice(0, 400)}`);
    continue;
  }
  if (kind === 'valid') {
    nValid++;
    if (!r.ok) bad(`REJECTED_VALID ${file} ${show(r)}`);
    else if (r.variant !== variant) bad(`WRONG_VARIANT ${file} parsed as ${r.variant}`);
  } else {
    nInvalid++;
    const expected = basename(file, '.json').split('@')[1] ?? 'malformed';
    if (r.ok) bad(`ACCEPTED_INVALID ${file} as ${r.variant}`);
    else if (r.code !== expected) bad(`WRONG_CODE ${file} expected ${expected} got ${r.code} (${r.message})`);
  }
}
for (const file of ts.keys()) if (!rust.has(file)) bad(`MISSING rust ${file}`);
if (!failed) console.log(`OK fixtures: ${nValid} valid, ${nInvalid} invalid, rust and ts agree on all`);

const uncovered = [...coverage].filter(([, c]) => c.valid === 0 || c.invalid === 0);
for (const [v, c] of uncovered) bad(`UNCOVERED ${v} valid=${c.valid} invalid=${c.invalid}`);
if (uncovered.length === 0) console.log(`OK coverage: every variant has valid and invalid fixtures (${coverage.size} variants)`);

const future = [...rust.keys()].find((f) => f.endsWith('/valid/event.unknown/future-type.json'));
const isUnknown = (x) => x?.ok && x.variant === 'event.unknown' && x.value.payload.original_type === 'teleport';
if (future && isUnknown(rust.get(future)) && isUnknown(ts.get(future))) console.log('OK unknown: future event type parses as unknown in rust and ts');
else bad('FAIL unknown: future event type did not parse as unknown in both');

process.exit(failed ? 1 : 0);
