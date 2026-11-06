#!/usr/bin/env node
// R5's live check (docs/M4-PLAN.md §5): deploy the bundle local workerd runs to the dev Worker
// `alethio-dev` with a 30-minute wipe window, replicate a local deployment holding a fixture session
// to it, compare chain shas and independent table digests, wipe it, redeploy without the window and
// see /admin/wipe answer 404. Uses no model calls. Run: node packages/agentctl/test/live-cf.mjs
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { ensureEnvProxy } from '../src/proxy.ts';

ensureEnvProxy();

const root = join(import.meta.dirname, '../../..');
const app = join(root, 'apps/control-plane');
const { configFor, startWorkerd } = await import(join(app, 'dev/workerd.ts'));
const { bootstrapCodes } = await import(join(app, 'dev/codes.ts'));
const { deployCloudflare, deployedSha, scriptSettings } = await import('../src/cmd-deploy.ts');
const { saveState } = await import('../src/client.ts');
const { replicate, digest, wipe } = await import('../src/cmd-repl.ts');

const NAME = 'alethio-dev';
const PORT = Number(process.env.LIVE_CF_PORT ?? 8844);
const LOCAL = ['repl_log', 'repl_pending', 'repl_state', 'repl_quarantine', 'local_meta'];
const LOCAL_USER = [...LOCAL, 'pairing_codes', 'a2a_sends', 'login_nonces', 'repl_progress', 'repl_attached'];
const work = mkdtempSync(join(tmpdir(), 'live-cf-'));
const lines = [];
const out = (l) => {
  lines.push(l);
  console.log(l);
};
let failed = false;
const check = (ok, line, why) => {
  out(ok ? line : `FAIL ${line.replace(/^OK /, '')}: ${why}`);
  if (!ok) failed = true;
};

/** The bundle both sides run: dist/worker.js. */
async function bundle() {
  const dist = join(app, 'dist/worker.js');
  return { file: dist, config: configFor(dist), how: 'dist/worker.js' };
}

function relay() {
  const proc = spawn(process.execPath, [join(root, 'scripts/egress-relay.mjs'), '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, NODE_USE_ENV_PROXY: '1' } });
  return new Promise((resolve) => createInterface({ input: proc.stdout }).on('line', (l) => l.startsWith('RELAY ') && resolve({ proc, url: `http://127.0.0.1:${l.slice(6)}` })));
}

async function json(url, init = {}) {
  const r = await fetch(url, { ...init, headers: { 'content-type': 'application/json', ...init.headers }, signal: AbortSignal.timeout(60_000) });
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text), headers: r.headers };
  } catch {
    return { status: r.status, body: text, headers: r.headers };
  }
}

/** Independent of src/repl: canonical JSON with sorted keys, REALs re-encoded as the shortest round trip. */
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}
const norm = (row) => Object.fromEntries(Object.entries(row).map(([k, x]) => [k, x && typeof x === 'object' && '$real' in x ? { $real: String(Number(x.$real)) } : x]));

function fileDigests(file, local) {
  const db = new DatabaseSync(file, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => t.name).filter((t) => !t.startsWith('sqlite_') && !t.startsWith('_cf_') && !local.includes(t));
  const out = {};
  for (const t of tables) {
    const cols = db.prepare(`SELECT name, pk FROM pragma_table_info('${t}') ORDER BY cid`).all();
    const keys = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => `"${c.name}"`);
    const sel = cols.map((c) => `typeof("${c.name}") AS "t_${c.name}", CAST("${c.name}" AS TEXT) AS "x_${c.name}", hex("${c.name}") AS "h_${c.name}"`).join(', ');
    const h = createHash('sha256');
    let n = 0;
    for (const row of db.prepare(`SELECT ${sel} FROM "${t}" ORDER BY ${keys.join(', ')}`).all()) {
      const r = {};
      for (const c of cols) {
        const type = row[`t_${c.name}`];
        const text = row[`x_${c.name}`];
        r[c.name] = type === 'null' ? null : type === 'integer' ? (Number.isSafeInteger(Number(text)) ? Number(text) : { $int: text }) : type === 'real' ? { $real: text } : type === 'blob' ? { $hex: row[`h_${c.name}`].toLowerCase() } : text;
      }
      h.update(`${n ? '\n' : ''}${canonical(norm(r))}`);
      n++;
    }
    out[t] = { rows: n, sha: h.digest('hex') };
  }
  const schema = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value ?? 0);
  return { tables: out, schema };
}

/** The same digests from read-only snapshot pages Cloudflare serves (no SQLite file there). */
async function pageDigests(cp, secret, cls, name, schema) {
  const acc = {};
  let cursor = null;
  for (let i = 0; i < 10_000; i++) {
    const r = await json(`${cp}/repl/${cls}/${encodeURIComponent(name)}/snapshot`, { method: 'POST', headers: { authorization: `Bearer ${secret}` }, body: JSON.stringify({ from: 'live-cf', schema, cursor, stream: 'digest', read_only: true }) });
    if (r.status !== 200 || r.body.error) throw new Error(`snapshot ${name}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    acc[r.body.table] ??= [];
    acc[r.body.table].push(...r.body.rows);
    if (!r.body.next) break;
    cursor = r.body.next;
  }
  const out = {};
  for (const [t, rows] of Object.entries(acc)) {
    const h = createHash('sha256');
    rows.forEach((row, i) => h.update(`${i ? '\n' : ''}${canonical(norm(row))}`));
    out[t] = { rows: rows.length, sha: h.digest('hex') };
  }
  return out;
}

function objectFile(data, cls, needle) {
  const dir = join(data, `control-plane-${cls}`);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sqlite') && x !== 'metadata.sqlite')) {
    const db = new DatabaseSync(join(dir, f), { readOnly: true });
    try {
      if (needle(db)) return join(dir, f);
    } catch {
      // Not this object.
    } finally {
      db.close();
    }
  }
  return null;
}

const secret = randomBytes(32).toString('hex');
const sealKey = randomBytes(32).toString('base64');
let wd = null;
let gate = null;
try {
  const b = await bundle();
  out(`OBSERVE bundle: ${b.how}`);
  gate = await relay();
  const data = join(work, 'local');
  const { node, device, env: codes } = bootstrapCodes();
  const url = `http://127.0.0.1:${PORT}`;
  wd = await startWorkerd({
    data,
    port: PORT,
    quiet: true,
    config: b.config,
    env: { ALETHIO_ORIGINS: url, ALETHIO_BOOTSTRAP_CODES: codes, ALETHIO_CP_ID: 'local', ALETHIO_CP_INDEX: '1', ALETHIO_CP_URL: url, ALETHIO_REPL_SECRET: secret, ALETHIO_SEAL_KEY: sealKey, ALETHIO_OUTBOUND_VIA: gate.url, ALETHIO_REPL_TICK_MS: '500' },
  });

  const claim = await json(`${url}/api/pair/claim`, { method: 'POST', headers: { origin: url }, body: JSON.stringify({ code: device.code, kind: 'device', name: 'live-cf' }) });
  const cookie = claim.headers.get('set-cookie').split(';')[0];
  const n = await json(`${url}/api/pair/claim`, { method: 'POST', body: JSON.stringify({ code: node.code, kind: 'node', name: 'laptop' }) });
  const created = await json(`${url}/api/sessions`, {
    method: 'POST',
    headers: { cookie, origin: url },
    body: JSON.stringify({ client_request_id: 'live-cf-1', prompt: 'fixture session for the live replication check', node: n.body.node, harness: 'claude-code', model: 'deepseek-flash', repo: { provider: 'node_local', node: n.body.node, name: 'scratch' } }),
  });
  if (created.status !== 200) throw new Error(`fixture session: ${created.status} ${JSON.stringify(created.body)}`);
  out(`OBSERVE fixture_session: ${created.body.session}`);

  const dep = await deployCloudflare({ name: NAME, cpId: 'cf', cpIndex: 2, bundle: b.file, replSecret: secret, sealKey, bootstrapCodes: null, allowWipeForMinutes: 30, origins: [] });
  out(`OBSERVE cf_url: ${dep.url}`);
  const settings = await scriptSettings(NAME);
  out(`OBSERVE cf_migration_tag: ${settings.migration_tag} classes: ${settings.classes.length} (${settings.classes.join(',')})`);
  const remote = await deployedSha(NAME);
  check(remote === dep.sha256, `OK same bundle: sha256 ${dep.sha256} local and deployed (GET workers/scripts/${NAME}/content/v2, part worker.js)`, `deployed ${remote}`);

  const state = join(work, 'agentctl.json');
  saveState(state, { cookies: { [url]: cookie } });
  let rep;
  for (let i = 0; ; i++) {
    try {
      rep = await replicate(state, url, dep.url, true);
      break;
    } catch (e) {
      if (i >= 5) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  const local = await digest(url, secret, null);
  const cf = await digest(dep.url, secret, null);
  let tables = 0;
  let chainOk = true;
  let digestOk = true;
  let independentOk = true;
  let cfRows = 0;
  const why = [];
  for (const o of local) {
    const c = cf.find((x) => x.name === o.name);
    if (!c || c.reply.tip.sha !== o.reply.tip.sha) (chainOk = false), why.push(`${o.name} chain`);
    if (!c || JSON.stringify(c.reply.tables) !== JSON.stringify(o.reply.tables)) (digestOk = false), why.push(`${o.name} tables`);
    const file =
      o.class === 'UserDO'
        ? objectFile(data, 'UserDO', (db) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'devices'").get())
        : objectFile(data, o.class, (db) => db.prepare("SELECT value FROM repl_state WHERE key = 'conf'").get()?.value.includes(`"name":"${o.name}"`));
    if (!file) {
      independentOk = false;
      why.push(`${o.name}: no SQLite file found`);
      continue;
    }
    const mine = fileDigests(file, o.class === 'UserDO' ? LOCAL_USER : LOCAL);
    const theirs = await pageDigests(dep.url, secret, o.class, o.name, mine.schema);
    for (const [t, d] of Object.entries(mine.tables)) {
      tables++;
      cfRows += d.rows;
      if (theirs[t]?.sha !== d.sha) (independentOk = false), why.push(`${o.name}.${t}: file ${d.sha.slice(0, 12)} pages ${theirs[t]?.sha.slice(0, 12)}`);
    }
    cfRows += c?.reply.tip.seq ?? 0;
  }
  check(chainOk && digestOk && independentOk, `OK replicate local→cf: ${local.length} objects, lag 0, chain shas equal, table digests equal (${tables} tables, independent of src/repl)`, why.join('; '));

  const wiped = await wipe(dep.url, secret);
  await new Promise((r) => setTimeout(r, 1000));
  const after = await json(`${dep.url}/repl/UserDO/user%3Adefault/role`, { method: 'POST', headers: { authorization: `Bearer ${secret}` }, body: '{}' });
  check(after.status === 200 && after.body.tip.seq === 0, `OK wiped cf: ${wiped.wiped} objects`, JSON.stringify(after.body).slice(0, 200));

  await deployCloudflare({ name: NAME, cpId: 'cf', cpIndex: 2, bundle: b.file, replSecret: secret, sealKey, bootstrapCodes: null, allowWipeForMinutes: null, origins: [] });
  let disabled = 0;
  for (let i = 0; i < 20; i++) {
    disabled = (await json(`${dep.url}/admin/wipe`, { method: 'POST', headers: { authorization: `Bearer ${secret}` }, body: '{}' })).status;
    if (disabled === 404) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  check(disabled === 404, 'OK wipe disabled: /admin/wipe 404 after redeploy', `status ${disabled}`);
  const budget = 25_000;
  const estimate = cfRows * 4 + 200;
  out(`OBSERVE cf_rows_written: ${estimate} (estimate: 4 per replicated row and log entry plus state writes; budget ${budget})`);
  if (estimate > budget) failed = true;
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8'));
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length;
  check(deps === 0, 'OK agentctl deps: 0', `${deps} dependencies`);
  out(`OBSERVE replicate_objects: ${rep.objects}`);
} catch (e) {
  failed = true;
  out(`FAIL live-cf: ${e.stack ?? e}`);
} finally {
  await wd?.kill();
  gate?.proc.kill();
  rmSync(work, { recursive: true, force: true });
}
out(failed ? 'RESULT FAIL' : 'RESULT PASS');
process.exitCode = failed ? 1 : 0;
