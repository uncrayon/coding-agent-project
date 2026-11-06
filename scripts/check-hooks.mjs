#!/usr/bin/env node
// U3's lint over the control plane's replicated Durable Objects (docs/M4-PLAN.md §1.3, §5): every
// class builds its Repl and migrates through migrateReplicated; every public method that writes a
// captured table starts with writable() and commits in a finally; no direct alarm calls outside
// repl/hooks.ts; no REPLACE (it deletes a row on a secondary UNIQUE conflict without a DELETE
// trigger); no AUTOINCREMENT; every captured table has a primary key.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
const src = join(root, 'apps/control-plane/src');
const { LOCAL_TABLES } = await import(join(src, 'repl/classes.ts'));
const CLASSES = { 'user-do.ts': 'UserDO', 'registry-do.ts': 'RegistryDO', 'session-do.ts': 'SessionDO', 'swarm-do.ts': 'SwarmDO', 'board-do.ts': 'TaskBoardDO', 'topic-do.ts': 'TopicDO', 'repo-do.ts': 'RepoDO' };
/** Reads whose only write is bookkeeping (`last_seen`); they commit but stay served on a replica. */
const SIDE_EFFECT_READS = { UserDO: ['authenticate'] };
const PLATFORM = new Set(['constructor', 'fetch', 'alarm', 'webSocketMessage', 'webSocketClose', 'webSocketError']);

const problems = [];
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') ? [join(d, e.name)] : []));

function skipString(s, i) {
  const q = s[i++];
  while (i < s.length) {
    if (s[i] === '\\') i += 2;
    else if (s[i] === q) return i + 1;
    else if (q === '`' && s[i] === '$' && s[i + 1] === '{') i = matchBrace(s, i + 1) + 1;
    else i++;
  }
  throw new Error('unterminated string');
}

function matchBrace(s, i) {
  let depth = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '"' || c === "'" || c === '`') {
      i = skipString(s, i);
      continue;
    }
    if (s.startsWith('//', i)) i = s.indexOf('\n', i);
    else if (s.startsWith('/*', i)) i = s.indexOf('*/', i) + 2;
    else {
      if (c === '{') depth++;
      else if (c === '}' && --depth === 0) return i;
      i++;
    }
  }
  throw new Error('unbalanced braces');
}

/** Each method of the class body: name, visibility, first parameter, body text. */
function methods(text, cls) {
  const start = text.indexOf(`export class ${cls} `);
  const open = text.indexOf('{', start);
  const end = matchBrace(text, open);
  const body = text.slice(open + 1, end);
  const out = [];
  for (const m of body.matchAll(/^  (private |static )?(async )?([A-Za-z_]\w*)(<[^>]*>)?\(/gm)) {
    let i = m.index + m[0].length;
    let depth = 1;
    while (depth) depth += body[i] === '(' ? 1 : body[i] === ')' ? -1 : 0, i++;
    const params = body.slice(m.index + m[0].length, i - 1);
    const lineEnd = body.indexOf('{\n', i);
    const close = matchBrace(body, lineEnd);
    out.push({ name: m[3], private: m[1] === 'private ', static: m[1] === 'static ', firstParam: params.split(',')[0].trim(), body: body.slice(lineEnd + 1, close) });
  }
  return out;
}

const local = (cls) => new Set(LOCAL_TABLES[cls]);
function writesCaptured(cls, body) {
  const tables = [...body.matchAll(/\b(?:INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM)\s+(\w+)/g)].map((m) => m[1]);
  if (/this\.meta\.set\(/.test(body)) tables.push('meta');
  return tables.filter((t) => !local(cls).has(t));
}

let mutating = 0;
for (const [file, cls] of Object.entries(CLASSES)) {
  const text = readFileSync(join(src, file), 'utf8');
  if (!text.includes(`new Repl(ctx, env, "${cls}", this.alarms)`)) problems.push(`${cls}: no Repl`);
  if (!new RegExp(`migrateReplicated\\(this\\.sql, SCHEMA, "${cls}"\\)`).test(text)) problems.push(`${cls}: not migrated through migrateReplicated`);
  const ms = methods(text, cls);
  const alarm = ms.find((m) => m.name === 'alarm');
  if (!alarm || !alarm.body.includes('this.alarms.due(')) problems.push(`${cls}: alarm() does not dispatch by key`);
  const byName = new Map(ms.map((m) => [m.name, m]));
  const memo = new Map();
  const writes = (m, seen = new Set()) => {
    if (memo.has(m.name)) return memo.get(m.name);
    if (seen.has(m.name)) return false;
    seen.add(m.name);
    const direct = writesCaptured(cls, m.body).length > 0;
    const via = [...m.body.matchAll(/this\.(\w+)\(/g)].some(([, n]) => byName.has(n) && n !== m.name && writes(byName.get(n), seen));
    memo.set(m.name, direct || via);
    return direct || via;
  };
  for (const m of ms) {
    if (m.static || PLATFORM.has(m.name)) continue;
    const entry = !m.private && m.firstParam !== 'me: Row';
    if (!(entry || m.name === 'ownAlarm') || !writes(m)) continue;
    mutating++;
    const head = m.body.split('\n').slice(0, 4).join('\n');
    const guarded = /const readOnly = this\.repl\.writable\(\);\n\s+if \(readOnly\) (return|throw)/.test(head);
    const sideEffect = (SIDE_EFFECT_READS[cls] ?? []).includes(m.name) || m.name === 'ownAlarm';
    if (!guarded && !sideEffect) problems.push(`${cls}.${m.name} writes but does not start with writable()`);
    if (!/\} finally \{\n\s+this\.repl\.commit(Replicated)?\(/.test(m.body)) problems.push(`${cls}.${m.name} writes but does not commit in a finally`);
  }
  const steps = text.slice(text.indexOf('const SCHEMA'), text.indexOf('\n];', text.indexOf('const SCHEMA')));
  const dropped = new Set([...steps.matchAll(/DROP TABLE (\w+)/g)].map((m) => m[1]));
  for (const m of steps.matchAll(/CREATE TABLE (\w+)\(([\s\S]*?)\)`?",?\n|CREATE TABLE (\w+)\(([^"`]*)\)["`]/g)) {
    const table = m[1] ?? m[3];
    const cols = m[2] ?? m[4];
    if (local(cls).has(table)) continue;
    const later = steps.indexOf(`CREATE TABLE ${table}(`, m.index + 1) > 0;
    if (dropped.has(table) && !later) continue;
    if (!/PRIMARY KEY/.test(cols)) problems.push(`${cls}: captured table ${table} has no primary key`);
  }
}

let setAlarm = 0;
let replace = 0;
let autoinc = 0;
for (const f of walk(src)) {
  const rel = relative(src, f);
  const text = readFileSync(f, 'utf8');
  if (rel !== 'repl/hooks.ts' && rel !== 'workers.d.ts') {
    for (const m of text.matchAll(/storage\.(setAlarm|getAlarm|deleteAlarm)\(/g)) {
      setAlarm++;
      problems.push(`${rel}: direct ${m[1]}`);
    }
  }
  if (!rel.startsWith('repl/')) {
    for (const m of text.matchAll(/INSERT OR REPLACE|REPLACE INTO|UPDATE OR REPLACE/g)) {
      replace++;
      problems.push(`${rel}: ${m[0]}`);
    }
  }
  for (const m of text.matchAll(/AUTOINCREMENT/g)) {
    autoinc++;
    problems.push(`${rel}: AUTOINCREMENT`);
  }
}

if (problems.length) {
  for (const p of problems) console.log(`FAIL hooks: ${p}`);
  process.exit(1);
}
console.log(`OK hooks: ${Object.keys(CLASSES).length} classes, ${mutating} mutating methods start with writable() and end with commit(), ${setAlarm} direct setAlarm calls, ${replace} REPLACE, ${autoinc} AUTOINCREMENT, every captured table has a primary key`);
