// The M4 protocol checks protocol-check.sh runs after the corpus comparison: the allow-list for
// control-plane-only events, compatibility of M1 to M3 bodies, and RFC 8785 (JCS) hashing of the
// replication fixture log in Rust (jcs-check) and TypeScript.
// Usage: protocol-m4.mjs <rust.jsonl> <ts.jsonl> <jcs-check output> <log.json>
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { EVENT_TYPES } from '../packages/protocol/ts/src/parse.ts';
import { GENESIS_SHA, entryHashInput, jcs } from '../packages/protocol/ts/src/jcs.ts';

const [rustOut, tsOut, jcsOut, logFile] = process.argv.slice(2);
const byFile = (f) => new Map(readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((r) => [r.file.slice(r.file.indexOf('fixtures/') + 9), r]));
const rust = byFile(rustOut);
const ts = byFile(tsOut);
let failed = false;
const check = (ok, line, why) => {
  if (ok) console.log(line);
  else {
    failed = true;
    console.log(`FAIL ${line.replace(/^OK /, '')}: ${why}`);
  }
};
const both = (file, pred) => [rust, ts].every((m) => {
  const r = m.get(file);
  return r !== undefined && pred(r);
});

const forbidden = (t) => both(`invalid/node_to_cp.events/node-sends-${t}@forbidden.json`, (r) => !r.ok && r.code === 'forbidden');
const cpWrites = (file, t) => both(file, (r) => r.ok && r.value.type === t && r.value.actor.kind === 'control_plane');
check(
  forbidden('placement') && forbidden('epoch') && cpWrites('valid/event.placement/capability.json', 'placement') && cpWrites('valid/event.epoch/m4-handoff.json', 'epoch') && EVENT_TYPES.length === 26,
  'OK allow: cp writes placement and epoch; node writes neither',
  `forbidden placement=${forbidden('placement')} epoch=${forbidden('epoch')}, event types ${EVENT_TYPES.length}`,
);

const compat = [
  ['M3 hello parses with workspaces absent (git-worktree implied)', 'valid/node_to_cp.hello/canonical.json', (v) => v.capabilities.workspaces === undefined],
  ['M3 welcome parses with endpoints absent', 'valid/cp_to_node.welcome/canonical.json', (v) => v.endpoints === undefined && v.cp === undefined],
  ['M3 create body parses with nodes null and on_offline null', 'valid/api.create_session_request/m3-limits-floor.json', (v) => v.nodes === null && v.on_offline === null && v.move_after_ms === null && typeof v.node === 'string'],
  ['M1 epoch parses with mode absent', 'valid/event.epoch/canonical.json', (v) => v.payload.mode === undefined && v.payload.previous === undefined],
  ['M3 coord parses with fork null', 'valid/node_to_cp.coord/canonical.json', (v) => v.fork === null],
];
const bad = compat.filter(([, file, pred]) => !both(file, (r) => r.ok && pred(r.value)));
check(bad.length === 0, `OK compat: ${compat.map(([what]) => what).join('; ')}`, bad.map(([what]) => what).join('; '));

const r = JSON.parse(readFileSync(jcsOut, 'utf8'));
const log = JSON.parse(readFileSync(logFile, 'utf8'));
const sha = (s) => createHash('sha256').update(s).digest('hex');
const tsBodies = log.map((e) => sha(jcs({ seq: e.seq, epoch: e.epoch, ts: e.ts, kind: e.kind, cmds: e.cmds, changes: e.changes })));
let prev = GENESIS_SHA;
for (const e of log) prev = sha(entryHashInput(prev, e)) === e.sha ? e.sha : `mismatch at ${e.seq}`;
const row = log[1].changes[0].row;
const features = Boolean(row['\u{1F600}'] && row['\u{FF61}'] && row.big?.$int === '9223372036854775807' && row.r?.$real === '0.1' && row.blob?.$hex === '' && log[2].changes[0].op === 'tbl');
check(
  r.chain === prev && JSON.stringify(r.bodies) === JSON.stringify(tsBodies) && features,
  `OK replication: JCS (RFC 8785) bytes and chain sha of the fixture log agree in Rust and TS (sha ${prev})`,
  `rust chain ${r.chain}, ts chain ${prev}, bodies equal ${JSON.stringify(r.bodies) === JSON.stringify(tsBodies)}, fixture features ${features}`,
);

const tsOrder = jcs({ '\u{ff61}': 1, '\u{1f600}': 2, a: 3 });
const utf16First = tsOrder.indexOf('\u{1f600}') < tsOrder.indexOf('\u{ff61}');
const refuses = (v) => {
  try {
    jcs(v);
    return false;
  } catch {
    return true;
  }
};
check(
  r.order === tsOrder && utf16First && r.float_refused && r.unsafe_refused && refuses(0.5) && refuses(2 ** 53),
  'OK jcs: keys sorted by UTF-16 code units (non-BMP fixture), no bare float, no unsafe integer',
  `rust order ${r.order}, ts order ${tsOrder}, float refused rust=${r.float_refused}, unsafe refused rust=${r.unsafe_refused}`,
);
process.exit(failed ? 1 : 0);
