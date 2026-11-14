// The M5.2 protocol summary and compatibility check protocol-check.sh runs last
// (docs/M5.2-PLAN.md §1 and §5 U1). Every valid fixture as it stood at M5.1 must still parse, in
// Rust and TS, except the variants named in EXCEPTIONS; those must now be refused by both, so the
// exception is a fact the check sees, not a hope. An M5.1 `PlacementNeed` must read as `gateway`,
// and a hello whose harness says `auth: "harness_login"` must still parse.
// Usage: protocol-compat.mjs <rust.jsonl> <ts.jsonl> <m5.1 rust.jsonl> <m5.1 ts.jsonl> <generated dir> <new fixture list>
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

/** M5.2 added only optional or defaulted fields, so no M5.1 fixture is refused. */
const EXCEPTIONS = [];

const [rustOut, tsOut, m51Rust, m51Ts, genDir, newList] = process.argv.slice(2);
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
else console.log(`OK protocol: ${shapes} shapes, generated TS in sync, ${valid} valid and ${invalid} invalid fixtures agree in Rust and TS; new since M5.1 (${fresh.length}): ${fresh.join(' ')}`);

const tsM51 = new Map(rows(m51Ts).map((r) => [r.file, r]));
let parsed = 0;
let placements = 0;
for (const r of rows(m51Rust)) {
  const variant = basename(dirname(r.file));
  const t = tsM51.get(r.file);
  const name = `${variant}/${basename(r.file)}`;
  if (!t) {
    bad(`FAIL compat: no TS result for M5.1 fixture ${name}`);
    continue;
  }
  if (EXCEPTIONS.includes(variant)) {
    if (r.ok || t.ok) bad(`FAIL compat: M5.1 ${name} is a named exception but still parses (rust ${r.ok}, ts ${t.ok})`);
    continue;
  }
  if (r.ok && t.ok) parsed++;
  else bad(`FAIL compat: M5.1 fixture ${name} no longer parses: rust ${r.ok ? 'ok' : r.message} / ts ${t.ok ? 'ok' : t.message}`);
  if (variant === 'event.placement' && r.ok && t.ok) {
    placements++;
    for (const [side, x] of [['rust', r], ['ts', t]]) {
      if (JSON.stringify(x.value.payload.need.source) !== '{"kind":"gateway"}') bad(`FAIL compat: M5.1 ${name} reads source ${JSON.stringify(x.value.payload.need.source)} in ${side}, not gateway`);
    }
  }
}
if (placements === 0) bad('FAIL compat: no M5.1 event.placement fixture to check the source default on');

const helloFile = now.find((r) => r.file.endsWith('/valid/node_to_cp.hello/m52-harness-login-auth.json'));
const helloTs = rows(tsOut).find((r) => r.file === helloFile?.file);
const oldAuth = (x) => x?.ok && x.value.capabilities.harnesses.some((h) => h.auth === 'harness_login');
if (oldAuth(helloFile) && oldAuth(helloTs)) console.log('OK compat: a hello with auth harness_login still parses in rust and ts');
else bad('FAIL compat: the harness_login hello fixture does not parse in both');

if (!failed) console.log(`OK compat: every M5.1 fixture still parses (${parsed} fixtures; ${placements} PlacementNeed fixtures read source gateway; ${EXCEPTIONS.length} named exceptions)`);
process.exit(failed ? 1 : 0);
