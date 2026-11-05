import { DurableObject } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import { indexers } from './indexers.js';

const ZERO = '0'.repeat(40);
const TRUNK = 'refs/heads/main';
const CHUNK = 1 << 20;
const SIDEBAND_MAX = 65515;
const enc = new TextEncoder();
const dec = new TextDecoder();

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function pkt(data) {
  const b = typeof data === 'string' ? enc.encode(data) : data;
  return concat([enc.encode((b.length + 4).toString(16).padStart(4, '0')), b]);
}
const FLUSH = enc.encode('0000');

function band(n, data) {
  const out = [];
  for (let i = 0; i < data.length; i += SIDEBAND_MAX) out.push(pkt(concat([Uint8Array.of(n), data.subarray(i, i + SIDEBAND_MAX)])));
  return concat(out);
}

function readPkts(buf, stopAtFlush) {
  const lines = [];
  let pos = 0;
  while (pos + 4 <= buf.length) {
    const len = parseInt(dec.decode(buf.subarray(pos, pos + 4)), 16);
    if (Number.isNaN(len)) throw new Error(`bad pkt-line at ${pos}`);
    if (len === 0) {
      pos += 4;
      lines.push(null);
      if (stopAtFlush) break;
      continue;
    }
    lines.push(dec.decode(buf.subarray(pos + 4, pos + len)).replace(/\n$/, ''));
    pos += len;
  }
  return { lines, rest: buf.subarray(pos) };
}

async function readBody(req) {
  let body = req.body;
  if (!body) return new Uint8Array(0);
  if (req.headers.get('content-encoding') === 'gzip') body = body.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(body).arrayBuffer());
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gate = { barrier: null, stallMs: 0 };

async function testGate(log) {
  if (gate.stallMs) {
    const ms = gate.stallMs;
    gate.stallMs = 0;
    log.stalledMs = ms;
    await sleep(ms);
  }
  if (gate.barrier) {
    const b = gate.barrier;
    const released = new Promise((r) => b.waiters.push(r));
    if (b.waiters.length >= b.n) {
      gate.barrier = null;
      b.waiters.forEach((r) => r());
    }
    await Promise.race([released, sleep(b.timeoutMs)]);
    log.barrierReleasedAt = Date.now();
  }
}

class BlobStore {
  constructor(env, repo, stub) {
    this.env = env;
    this.repo = repo;
    this.stub = stub;
    this.kind = env.BLOB;
  }
  url(id) { return `http://packdir/${this.repo}-${id}.pack`; }
  async put(id, bytes) {
    if (this.kind === 'disk') {
      const r = await this.env.PACKDIR.fetch(this.url(id), { method: 'PUT', body: bytes });
      if (!r.ok) throw new Error(`disk PUT ${r.status}`);
      return 1;
    }
    let seq = 0;
    for (let i = 0; i < bytes.length; i += CHUNK) await this.stub.putChunk(id, seq++, bytes.slice(i, i + CHUNK));
    return seq;
  }
  async *read(id, chunks) {
    if (this.kind === 'disk') {
      const r = await this.env.PACKDIR.fetch(this.url(id));
      if (!r.ok) throw new Error(`disk GET ${r.status}`);
      const reader = r.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        yield value;
      }
    }
    for (let seq = 0; seq < chunks; seq++) yield new Uint8Array(await this.stub.getChunk(id, seq));
  }
}

function streamFrom(gen) {
  const it = gen();
  return new ReadableStream({
    async pull(c) {
      const { value, done } = await it.next();
      if (done) c.close();
      else c.enqueue(value);
    },
  });
}

function capsOf(line) {
  const i = line.indexOf('\0');
  return i < 0 ? [line, []] : [line.slice(0, i), line.slice(i + 1).trim().split(' ')];
}

async function infoRefs(stub, env, service) {
  const { refs, head } = await stub.advertise(service === 'git-receive-pack' && env.ADVERTISE === 'trunk');
  const caps = service === 'git-upload-pack'
    ? `multi_ack_detailed side-band-64k ofs-delta no-progress${head ? ` symref=HEAD:${head}` : ''} agent=baby-pando/0`
    : 'report-status delete-refs side-band-64k ofs-delta no-thin quiet agent=baby-pando/0';
  const lines = [];
  const all = service === 'git-upload-pack' && head ? [{ name: 'HEAD', tip: refs.find((r) => r.name === head).tip }, ...refs] : refs;
  if (all.length === 0) lines.push(pkt(`${ZERO} capabilities^{}\0${caps}\n`));
  all.forEach((r, i) => lines.push(pkt(i === 0 ? `${r.tip} ${r.name}\0${caps}\n` : `${r.tip} ${r.name}\n`)));
  const body = concat([pkt(`# service=${service}\n`), FLUSH, ...lines, FLUSH]);
  return new Response(body, {
    headers: { 'content-type': `application/x-${service}-advertisement`, 'cache-control': 'no-cache' },
  });
}

async function receivePack(req, env, stub, repo) {
  const body = await readBody(req);
  const { lines, rest } = readPkts(body, true);
  const commands = [];
  let caps = [];
  for (const line of lines) {
    if (line === null) break;
    const [cmd, c] = capsOf(line);
    if (commands.length === 0) caps = c;
    const [old, neu, ref] = cmd.split(' ');
    commands.push({ old, new: neu, ref });
  }
  const result = new Response(null, { headers: { 'content-type': 'application/x-git-receive-pack-result' } });
  if (commands.length === 0) return result;
  const log = { kind: 'push', indexer: env.INDEXER, advertise: env.ADVERTISE, blob: env.BLOB, commands, packBytes: rest.length };
  let unpack = 'ok';
  let pack = null;
  if (commands.some((c) => c.new !== ZERO)) {
    try {
      const idx = await indexers[env.INDEXER](rest);
      log.indexedAt = Date.now();
      const chunks = await new BlobStore(env, repo, stub).put(idx.id, rest);
      log.storedAt = Date.now();
      const entries = idx.objects && idx.objects[0] && idx.objects[0].stop !== undefined ? idx.objects : null;
      pack = { id: idx.id, bytes: rest.length, count: idx.count, chunks, commits: idx.commits, entries };
      log.packId = idx.id;
      log.packObjects = idx.count;
    } catch (e) {
      unpack = `error ${e.message}`;
    }
  }
  let results;
  if (unpack === 'ok') {
    await testGate(log);
    results = await stub.commitPush(commands, pack, env.ADVERTISE, log);
  } else {
    results = commands.map((c) => ({ ref: c.ref, ok: false, reason: 'unpacker error' }));
    log.error = unpack;
    await stub.appendLog(log);
  }
  const report = concat([
    pkt(`unpack ${unpack}\n`),
    ...results.map((r) => pkt(r.ok ? `ok ${r.ref}\n` : `ng ${r.ref} ${r.reason}\n`)),
    FLUSH,
  ]);
  const out = caps.includes('side-band-64k') ? concat([band(1, report), FLUSH]) : report;
  return new Response(out, result);
}

function ofsBytes(d) {
  const out = [d & 0x7f];
  d = Math.floor(d / 128);
  while (d > 0) {
    d -= 1;
    out.unshift(0x80 | (d & 0x7f));
    d = Math.floor(d / 128);
  }
  return Uint8Array.from(out);
}

function* splice(pack, p, outPos) {
  const drop = new Set(p.drop);
  const oidAt = new Map(p.entries.map((e) => [e.offset, e.oid]));
  const moved = new Map();
  for (const e of p.entries) {
    if (drop.has(e.offset)) continue;
    moved.set(e.offset, outPos);
    let piece;
    if (e.raw === 6) {
      let n = 0;
      while (pack[e.offset + n] & 0x80) n++;
      const typeSize = pack.slice(e.offset, e.offset + n + 1);
      const data = pack.subarray(e.dataAt, e.stop);
      if (moved.has(e.base)) piece = concat([typeSize, ofsBytes(outPos - moved.get(e.base)), data]);
      else {
        typeSize[0] = (typeSize[0] & 0x8f) | 0x70;
        piece = concat([typeSize, Uint8Array.from(oidAt.get(e.base).match(/../g), (h) => parseInt(h, 16)), data]);
      }
    } else piece = pack.subarray(e.offset, e.stop);
    outPos += piece.length;
    yield piece;
  }
}

async function uploadPack(req, env, stub, repo) {
  const body = await readBody(req);
  const { lines } = readPkts(body, false);
  const wants = [];
  const haves = [];
  let caps = [];
  let done = false;
  for (const line of lines) {
    if (line === null) continue;
    if (line.startsWith('want ')) {
      const [w, ...c] = line.slice(5).split(' ');
      if (wants.length === 0) caps = c;
      wants.push(w);
    } else if (line.startsWith('have ')) haves.push(line.slice(5, 45));
    else if (line === 'done') done = true;
  }
  const headers = { 'content-type': 'application/x-git-upload-pack-result', 'cache-control': 'no-cache' };
  const plan = await stub.planFetch(wants, haves, done);
  if (plan.error) return new Response(concat([pkt(`ERR ${plan.error}\n`)]), { headers });
  const known = new Set(plan.known);
  const common = haves.filter((h) => known.has(h));
  const last = common.at(-1);
  const negotiation = common.map((h) => pkt(`ACK ${h} common\n`));
  if (!done) {
    if (last) negotiation.push(pkt(`ACK ${last} ready\n`));
    negotiation.push(pkt('NAK\n'));
    return new Response(concat(negotiation), { headers });
  }
  negotiation.push(pkt(last ? `ACK ${last}\n` : 'NAK\n'));
  const ack = concat(negotiation);
  const store = new BlobStore(env, repo, stub);
  const sideband = caps.includes('side-band-64k') || caps.includes('side-band');
  const progress = !caps.includes('no-progress');
  const count = plan.packs.reduce((n, p) => n + p.sendCount, 0);
  const frame = (data) => (sideband ? band(1, data) : data);
  return new Response(streamFrom(async function* () {
    yield ack;
    if (sideband && progress) {
      yield band(2, enc.encode(`baby-pando: ${plan.packs.length} stored packs, ${count} objects, ${plan.bytes} pack bytes\n`));
    }
    const hash = createHash('sha1');
    const header = new Uint8Array(12);
    header.set(enc.encode('PACK'));
    new DataView(header.buffer).setUint32(4, 2);
    new DataView(header.buffer).setUint32(8, count);
    hash.update(header);
    yield frame(header);
    let outPos = 12;
    for (const p of plan.packs) {
      if (p.drop) {
        const parts = [];
        for await (const chunk of store.read(p.id, p.chunks)) parts.push(chunk);
        for (const piece of splice(concat(parts), p, outPos)) {
          hash.update(piece);
          outPos += piece.length;
          yield frame(piece);
        }
        continue;
      }
      outPos += p.bytes - 32;
      let at = 0;
      const lo = 12;
      const hi = p.bytes - 20;
      for await (const chunk of store.read(p.id, p.chunks)) {
        const s = Math.max(lo - at, 0);
        const e = Math.min(hi - at, chunk.length);
        at += chunk.length;
        if (e <= s) continue;
        const piece = chunk.subarray(s, e);
        hash.update(piece);
        yield frame(piece);
      }
    }
    await stub.appendLog({ kind: 'sent', packs: plan.packs.length, objects: count, bytes: outPos + 20 });
    yield frame(new Uint8Array(hash.digest()));
    if (sideband) yield FLUSH;
  }), { headers });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/_test/barrier') {
      gate.barrier = { n: Number(url.searchParams.get('n')), waiters: [], timeoutMs: Number(url.searchParams.get('ms') || 10000) };
      return new Response('armed\n');
    }
    if (url.pathname === '/_test/stall') {
      gate.stallMs = Number(url.searchParams.get('ms'));
      return new Response('armed\n');
    }
    if (url.pathname === '/_bench') {
      const buf = await readBody(req);
      const n = Number(url.searchParams.get('n') || 1);
      let r;
      for (let i = 0; i < n; i++) r = await indexers[url.searchParams.get('indexer')](buf);
      const digest = (rows) => rows && createHash('sha1').update(rows.sort().join('\n')).digest('hex').slice(0, 12);
      return Response.json({
        count: r.count,
        objects: r.objects && r.objects.length,
        commits: r.commits && r.commits.length,
        objectsDigest: digest(r.objects && r.objects.map((o) => `${o.oid} ${o.offset}`)),
        commitsDigest: digest(r.commits && r.commits.map((c) => `${c.oid} ${c.parents.join(',')}`)),
      });
    }
    const m = url.pathname.match(/^\/([A-Za-z0-9_-]+)\.git\/(info\/refs|git-upload-pack|git-receive-pack|_log|_state)$/);
    if (!m) return new Response('not found\n', { status: 404 });
    const [, repo, op] = m;
    const stub = env.REPO.get(env.REPO.idFromName(repo));
    if (op === 'info/refs') {
      const service = url.searchParams.get('service');
      if (service !== 'git-upload-pack' && service !== 'git-receive-pack') return new Response('dumb http not supported\n', { status: 403 });
      return infoRefs(stub, env, service);
    }
    if (op === 'git-receive-pack') return receivePack(req, env, stub, repo);
    if (op === 'git-upload-pack') return uploadPack(req, env, stub, repo);
    if (op === '_log') return Response.json(await stub.getLog());
    return Response.json(await stub.getState());
  },
};

export class RepoDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS packs(id TEXT PRIMARY KEY, bytes INTEGER, count INTEGER, chunks INTEGER, created INTEGER);
      CREATE TABLE IF NOT EXISTS pack_chunks(pack_id TEXT, seq INTEGER, data BLOB, PRIMARY KEY(pack_id, seq));
      CREATE TABLE IF NOT EXISTS refs(name TEXT PRIMARY KEY, tip TEXT, version INTEGER);
      CREATE TABLE IF NOT EXISTS ref_versions(id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT, old TEXT, new TEXT, pack_id TEXT, created INTEGER);
      CREATE TABLE IF NOT EXISTS version_deps(version INTEGER, dep INTEGER);
      CREATE TABLE IF NOT EXISTS commits(oid TEXT PRIMARY KEY, pack_id TEXT);
      CREATE TABLE IF NOT EXISTS commit_parents(oid TEXT, parent TEXT);
      CREATE TABLE IF NOT EXISTS pack_objects(pack_id TEXT, offset INTEGER, oid TEXT, data_at INTEGER, stop INTEGER, raw INTEGER, base INTEGER, PRIMARY KEY(pack_id, offset));
      CREATE INDEX IF NOT EXISTS commit_parents_oid ON commit_parents(oid);
      CREATE INDEX IF NOT EXISTS ref_versions_new ON ref_versions(new);
      CREATE TABLE IF NOT EXISTS log(id INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT);
    `);
  }

  rows(q, ...args) { return this.sql.exec(q, ...args).toArray(); }

  advertise(trunkOnly) {
    const refs = this.rows('SELECT name, tip FROM refs ORDER BY name').filter((r) => !trunkOnly || r.name === TRUNK);
    const head = this.rows('SELECT name FROM refs WHERE name = ?', TRUNK).length ? TRUNK : null;
    return { refs, head };
  }

  putChunk(id, seq, data) {
    this.sql.exec('INSERT OR REPLACE INTO pack_chunks(pack_id, seq, data) VALUES (?, ?, ?)', id, seq, data);
  }

  getChunk(id, seq) {
    return this.rows('SELECT data FROM pack_chunks WHERE pack_id = ? AND seq = ?', id, seq)[0].data;
  }

  isAncestor(anc, desc) {
    if (anc === desc) return true;
    return this.rows(`
      WITH RECURSIVE a(oid) AS (SELECT ? UNION SELECT p.parent FROM commit_parents p JOIN a ON p.oid = a.oid)
      SELECT 1 AS hit FROM a WHERE oid = ? LIMIT 1`, desc, anc).length > 0;
  }

  commitPush(commands, pack, advertise, log) {
    const t = Date.now();
    const results = this.ctx.storage.transactionSync(() => {
      if (pack) {
        const fresh = this.sql.exec('INSERT OR IGNORE INTO packs(id, bytes, count, chunks, created) VALUES (?, ?, ?, ?, ?)', pack.id, pack.bytes, pack.count, pack.chunks, t).rowsWritten > 0;
        for (const o of (fresh && pack.entries) || []) {
          this.sql.exec('INSERT INTO pack_objects(pack_id, offset, oid, data_at, stop, raw, base) VALUES (?, ?, ?, ?, ?, ?, ?)', pack.id, o.offset, o.oid, o.dataAt, o.stop, o.raw, o.base);
        }
        for (const c of pack.commits || []) {
          if (this.sql.exec('INSERT OR IGNORE INTO commits(oid, pack_id) VALUES (?, ?)', c.oid, pack.id).rowsWritten === 0) continue;
          for (const p of c.parents) this.sql.exec('INSERT INTO commit_parents(oid, parent) VALUES (?, ?)', c.oid, p);
        }
      }
      return commands.map((c) => {
        const cur = this.rows('SELECT tip, version FROM refs WHERE name = ?', c.ref)[0];
        const tip = cur ? cur.tip : ZERO;
        const advertised = advertise === 'all' || c.ref === TRUNK;
        if (advertised && c.old !== tip) {
          const reason = c.new !== ZERO && tip !== ZERO && !this.isAncestor(tip, c.new) ? 'non-fast-forward' : 'stale old value';
          return { ref: c.ref, ok: false, reason: `${reason} (ref is at ${tip.slice(0, 7)}, push expected ${c.old.slice(0, 7)})` };
        }
        if (!advertised && tip !== ZERO) {
          if (c.new === ZERO) return { ref: c.ref, ok: false, reason: 'delete of unadvertised ref' };
          if (!pack || !pack.commits) return { ref: c.ref, ok: false, reason: 'cannot check fast-forward without a pack index' };
          if (!this.isAncestor(tip, c.new)) return { ref: c.ref, ok: false, reason: `non-fast-forward (ref is at ${tip.slice(0, 7)})` };
        }
        const deps = advertise === 'all'
          ? this.rows('SELECT version FROM refs').map((r) => r.version)
          : this.rows('SELECT version FROM refs WHERE name = ?', TRUNK).map((r) => r.version);
        const v = this.sql.exec('INSERT INTO ref_versions(ref, old, new, pack_id, created) VALUES (?, ?, ?, ?, ?) RETURNING id',
          c.ref, tip, c.new, c.new === ZERO ? null : pack && pack.id, t).one().id;
        for (const d of deps) this.sql.exec('INSERT INTO version_deps(version, dep) VALUES (?, ?)', v, d);
        if (c.new === ZERO) this.sql.exec('DELETE FROM refs WHERE name = ?', c.ref);
        else this.sql.exec('INSERT OR REPLACE INTO refs(name, tip, version) VALUES (?, ?, ?)', c.ref, c.new, v);
        return { ref: c.ref, ok: true, version: v };
      });
    });
    this.appendLog({ ...log, results, casAt: t });
    return results;
  }

  planFetch(wants, haves, done) {
    const known = haves.filter((h) => this.rows('SELECT 1 FROM commits WHERE oid = ? UNION SELECT 1 FROM ref_versions WHERE new = ?', h, h).length);
    if (!done) return { known };
    const have = new Set();
    for (const h of known) {
      for (const r of this.rows(`WITH RECURSIVE a(oid) AS (SELECT ? UNION SELECT p.parent FROM commit_parents p JOIN a ON p.oid = a.oid) SELECT oid FROM a`, h)) have.add(r.oid);
    }
    const start = [];
    for (const w of wants) {
      const v = this.rows('SELECT id FROM ref_versions WHERE new = ? ORDER BY id DESC LIMIT 1', w)[0]
        || this.rows('SELECT v.id FROM commits c JOIN ref_versions v ON v.pack_id = c.pack_id WHERE c.oid = ? ORDER BY v.id LIMIT 1', w)[0];
      if (!v) return { error: `upload-pack: not our ref ${w}` };
      start.push(v.id);
    }
    const seen = new Set();
    const firstVersion = new Map();
    const stack = [...start];
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      const v = this.rows('SELECT new, pack_id FROM ref_versions WHERE id = ?', id)[0];
      if (v.pack_id && !have.has(v.new)) firstVersion.set(v.pack_id, Math.min(id, firstVersion.get(v.pack_id) ?? id));
      for (const d of this.rows('SELECT dep FROM version_deps WHERE version = ?', id)) stack.push(d.dep);
    }
    const packs = [...firstVersion.keys()]
      .sort((a, b) => firstVersion.get(a) - firstVersion.get(b))
      .map((id) => this.rows('SELECT id, bytes, count, chunks FROM packs WHERE id = ?', id)[0]);
    const sent = new Set();
    let dropped = 0;
    for (const p of packs) {
      const rows = this.rows('SELECT offset, oid, data_at AS dataAt, stop, raw, base FROM pack_objects WHERE pack_id = ? ORDER BY offset', p.id);
      const dup = rows.filter((r) => sent.has(r.oid));
      for (const r of rows) sent.add(r.oid);
      p.sendCount = p.count - dup.length;
      if (dup.length) {
        p.entries = rows;
        p.drop = dup.map((r) => r.offset);
        dropped += dup.length;
      }
    }
    const bytes = packs.reduce((n, p) => n + p.bytes, 0);
    this.appendLog({ kind: 'fetch', wants, haves: haves.length, knownHaves: known.length, versionsWalked: seen.size, packs: packs.length, objects: packs.reduce((n, p) => n + p.count, 0), duplicatesDropped: dropped, storedBytes: bytes, wantList: wants, haveList: known });
    return { known, packs, bytes };
  }

  appendLog(entry) { this.sql.exec('INSERT INTO log(json) VALUES (?)', JSON.stringify(entry)); }
  getLog() { return this.rows('SELECT json FROM log ORDER BY id').map((r) => JSON.parse(r.json)); }
  getState() {
    return {
      refs: this.rows('SELECT * FROM refs ORDER BY name'),
      versions: this.rows('SELECT * FROM ref_versions ORDER BY id'),
      packs: this.rows('SELECT id, bytes, count, chunks FROM packs ORDER BY created'),
      commits: this.rows('SELECT count(*) AS n FROM commits')[0].n,
      chunkBytes: this.rows('SELECT coalesce(sum(length(data)),0) AS n FROM pack_chunks')[0].n,
      dbBytes: this.ctx.storage.sql.databaseSize,
    };
  }
}
