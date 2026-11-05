import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, openSync } from 'node:fs';
import { resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname);
export const RUN = `${ROOT}/.run`;
const WORKERD = `${ROOT}/node_modules/.bin/workerd`;

export const NODES = {
  A: { port: 8801, index: 0 },
  B: { port: 8802, index: 1 },
  C: { port: 8803, index: 2 },
  W: { port: 8804, index: 3 },
};
export const url = (n) => `http://127.0.0.1:${NODES[n].port}`;
export const NODE_URLS = Object.fromEntries(Object.keys(NODES).map((n) => [n, url(n)]));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const procs = {};

function config(name) {
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "disk", disk = (path = "${RUN}/data/${name}", writable = true)),
    (name = "net", network = (allow = ["public", "private", "local"])),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:${NODES[name].port}", http = (), service = "main") ],
);

const worker :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "../worker.js") ],
  compatibilityDate = "2026-10-01",
  durableObjectNamespaces = [
    (className = "SessionDO", uniqueKey = "m0-4-session", enableSql = true),
    (className = "LeaseDO", uniqueKey = "m0-4-lease", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "disk"),
  bindings = [
    (name = "SESSION", durableObjectNamespace = "SessionDO"),
    (name = "LEASE", durableObjectNamespace = "LeaseDO"),
    (name = "NODE", text = "${name}"),
  ],
  globalOutbound = "net",
);
`;
}

export async function start(name) {
  mkdirSync(`${RUN}/data/${name}`, { recursive: true });
  const cfg = `${RUN}/${name}.capnp`;
  writeFileSync(cfg, config(name));
  const log = openSync(`${RUN}/${name}.log`, 'a');
  const p = spawn(WORKERD, ['serve', '--experimental', cfg], { stdio: ['ignore', log, log] });
  procs[name] = p;
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(`${url(name)}/health`, { signal: AbortSignal.timeout(500) });
      if (r.ok) return p;
    } catch {}
    if (p.exitCode !== null) throw new Error(`workerd ${name} exited ${p.exitCode}, see ${RUN}/${name}.log`);
    await sleep(50);
  }
  throw new Error(`workerd ${name} did not become healthy`);
}

export async function signal(name, sig) {
  const p = procs[name];
  p.kill(sig);
  if (sig === 'SIGKILL' || sig === 'SIGTERM') {
    await new Promise((r) => (p.exitCode !== null || p.signalCode !== null ? r() : p.once('exit', r)));
    delete procs[name];
  }
}

export async function stopAll() {
  for (const name of Object.keys(procs)) {
    procs[name].kill('SIGCONT');
    await signal(name, 'SIGTERM');
  }
}

export async function call(node, path, body, timeoutMs = 15000) {
  const init = body === undefined
    ? { signal: AbortSignal.timeout(timeoutMs) }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) };
  const r = await fetch(`${url(node)}${path}`, init);
  return { status: r.status, body: await r.json() };
}

export const state = async (node, session) => (await call(node, `/s/${session}/state`)).body;
export const dump = async (node, session) => (await call(node, `/s/${session}/dump`)).body;

export async function init(session, roles, opts = {}) {
  const primary = Object.keys(roles).find((n) => roles[n] === 'primary');
  const ordered = Object.entries(roles).sort((x, y) => (x[1] === 'primary') - (y[1] === 'primary'));
  for (const [node, role] of ordered) {
    const r = await call(node, `/s/${session}/init`, {
      session, node, nodeIndex: NODES[node].index, nodes: NODE_URLS, role, primary,
      peers: role === 'primary' ? Object.keys(roles).filter((n) => n !== node) : [],
      ...opts,
    });
    if (r.status !== 200) throw new Error(`init ${session}@${node}: ${JSON.stringify(r.body)}`);
  }
}

// One client that keeps appending distinct events. Every outcome is recorded by eid.
export function writer(session, target, { prefix, concurrency = 4, limit = Infinity, ack = 'local', timeoutMs = 2000 } = {}) {
  const results = [];
  let n = 0;
  let stopped = false;
  const ctl = { target, results, acked: 0 };
  const worker = async () => {
    while (!stopped && n < limit) {
      const eid = `${prefix}-${n++}`;
      const node = ctl.target;
      const sentAt = Date.now();
      let rec;
      try {
        const r = await call(node, `/s/${session}/append`, { type: 'message_chunk', payload: { eid, sentAt }, eid, ack }, timeoutMs);
        rec = { eid, node, status: r.status, body: r.body, sentAt, at: Date.now() };
      } catch (e) {
        rec = { eid, node, status: 'timeout', sentAt, at: Date.now() };
      }
      if (rec.status === 200) ctl.acked++;
      results.push(rec);
      if (rec.status !== 200 && rec.status !== 'timeout') await sleep(5);
    }
  };
  ctl.done = Promise.all(Array.from({ length: concurrency }, worker));
  ctl.stop = async () => { stopped = true; await ctl.done; return results; };
  return ctl;
}

export async function waitFor(pred, timeoutMs = 15000, every = 50) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await pred()) return Date.now() - t0;
    await sleep(every);
  }
  return null;
}

export async function waitSynced(session, nodes, timeoutMs = 15000) {
  return waitFor(async () => {
    const ss = await Promise.all(nodes.map((n) => state(n, session).catch(() => null)));
    if (ss.some((x) => !x)) return false;
    return ss.every((x) => x.hash === ss[0].hash);
  }, timeoutMs);
}

// Client failover: resend every write that did not get a 200 to the new primary, same eid.
export async function retryAt(session, node, failed, concurrency = 8) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (i < failed.length) {
      const f = failed[i++];
      const r = await call(node, `/s/${session}/append`, { type: 'message_chunk', payload: { eid: f.eid, sentAt: f.sentAt }, eid: f.eid });
      out.push({ eid: f.eid, node, status: r.status, body: r.body, sentAt: Date.now(), at: Date.now(), retry: true });
    }
  }));
  return out;
}

// Invariants over one node's final log, checked against what clients were told.
// 409 is a definitive rejection; 503 and timeouts are "outcome unknown".
export function audit(log, results) {
  const seqs = log.events.map((e) => e[0]);
  const eids = log.events.map((e) => e[2]);
  const present = new Set(eids);
  const quarantined = new Set(log.quarantine.map((e) => e[2]));
  const sent = new Set(results.map((r) => r.eid));
  const acked = new Set(results.filter((r) => r.status === 200).map((r) => r.eid));
  const rejectedOnly = [...sent].filter((e) => !acked.has(e) && results.some((r) => r.eid === e && r.status === 409));
  const lost = [...acked].filter((e) => !present.has(e));
  let epochRegress = 0;
  for (let i = 1; i < log.events.length; i++) if (log.events[i][1] < log.events[i - 1][1]) epochRegress++;
  return {
    count: seqs.length,
    markers: log.events.filter((e) => e[3] === 'epoch').length,
    gaps: seqs.filter((s, i) => s !== i + 1).length,
    dups: eids.length - present.size,
    epochRegress,
    sent: sent.size,
    acked: acked.size,
    ackedLost: lost.length,
    lostInQuarantine: lost.filter((e) => quarantined.has(e)).length,
    rejected: rejectedOnly.length,
    rejectedPresent: rejectedOnly.filter((e) => present.has(e)).length,
    unknown: [...sent].filter((e) => !acked.has(e) && !rejectedOnly.includes(e)).length,
    sentMissing: [...sent].filter((e) => !present.has(e)).length,
    lostEids: lost,
  };
}
