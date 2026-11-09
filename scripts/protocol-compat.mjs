// The M5.1 protocol summary and compatibility check protocol-check.sh runs last
// (docs/M5.1-PLAN.md §5 U1). Every valid fixture as it stood at M5 must still parse, in Rust and
// TS, except the variants named in EXCEPTIONS; those must now be refused by both, so the
// exception is a fact the check sees, not a hope.
// Usage: protocol-compat.mjs <rust.jsonl> <ts.jsonl> <m5 rust.jsonl> <m5 ts.jsonl> <generated dir> <new fixture list>
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

/** me_response gained two required fields; the PWA and the control plane ship in one bundle. */
const EXCEPTIONS = ['api.me_response'];

const [rustOut, tsOut, m5Rust, m5Ts, genDir, newList] = process.argv.slice(2);
const lines = (f) => readFileSync(f, 'utf8').split('\n').filter(Boolean);
const rows = (f) => lines(f).map((l) => JSON.parse(l));
let failed = false;
const bad = (l) => {
  failed = true;
  console.log(l);
};

const now = rows(rustOut);
const kindOf = (file) => basename(dirname(dirname(file)));
const valid = now.filter((r) => kindOf(r.file) === 'valid').length;
const invalid = now.length - valid;
const shapes = readdirSync(genDir).filter((f) => f.endsWith('.ts') && f !== 'index.ts').length;
const fresh = lines(newList);
if (rows(tsOut).length !== now.length) bad(`FAIL protocol: ${now.length} Rust results, ${rows(tsOut).length} TS`);
else console.log(`OK protocol: ${shapes} shapes, generated TS in sync, ${valid} valid and ${invalid} invalid fixtures agree in Rust and TS; new since M5 (${fresh.length}): ${fresh.join(' ')}`);

const tsM5 = new Map(rows(m5Ts).map((r) => [r.file, r]));
let parsed = 0;
for (const r of rows(m5Rust)) {
  const variant = basename(dirname(r.file));
  const t = tsM5.get(r.file);
  const name = `${variant}/${basename(r.file)}`;
  if (!t) {
    bad(`FAIL compat: no TS result for M5 fixture ${name}`);
    continue;
  }
  if (EXCEPTIONS.includes(variant)) {
    if (r.ok || t.ok) bad(`FAIL compat: M5 ${name} is a named exception but still parses (rust ${r.ok}, ts ${t.ok})`);
    continue;
  }
  if (r.ok && t.ok) parsed++;
  else bad(`FAIL compat: M5 fixture ${name} no longer parses: rust ${r.ok ? 'ok' : r.message} / ts ${t.ok ? 'ok' : t.message}`);
}
if (!failed) console.log(`OK compat: every M5 fixture still parses (${parsed} fixtures; ${EXCEPTIONS.length} named exception: ${EXCEPTIONS.map((v) => v.slice(4)).join(', ')})`);
process.exit(failed ? 1 : 0);
