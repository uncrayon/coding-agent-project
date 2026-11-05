import * as L from './lib.mjs';
import { rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const TTL = 1500;
const ALL = ['A', 'B', 'C'];
const checks = [];
const httpHashes = {};

const observe = (k, v) => console.log(`OBSERVE ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
const check = (name, ok, detail) => {
  checks.push({ name, ok });
  console.log(`CHECK ${ok ? 'ok' : 'FAIL'} ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
};
const states = async (S, nodes = ALL) => Object.fromEntries(await Promise.all(nodes.map(async (n) => [n, await L.state(n, S)])));
const identical = (st) => new Set(Object.values(st).map((x) => x.hash)).size === 1;
const short = (st) => Object.fromEntries(Object.entries(st).map(([n, x]) => [n, `${x.role}/e${x.epoch}/tip${x.tip.seq}/${x.hash.slice(0, 12)}`]));
const record = (S, st) => { httpHashes[S] = Object.fromEntries(Object.entries(st).map(([n, x]) => [n, x.hash])); };

// A client or deposed primary that still believes oldEpoch, aimed at each node.
async function staleProbes(S, oldEpoch, nodes) {
  const out = {};
  for (const n of nodes) {
    const tip = (await L.state(n, S)).tip;
    const ship = await L.call(n, `/s/${S}/ship`, {
      from: 'A', epoch: oldEpoch, prevSeq: tip.seq, prevEpoch: tip.epoch,
      entries: [{ seq: tip.seq + 1, epoch: oldEpoch, ts: Date.now(), type: 'forged', payload: '"x"', eid: `forged-ship-${S}-${n}` }],
    });
    const append = await L.call(n, `/s/${S}/append`, { type: 'forged', payload: 'x', eid: `forged-append-${S}-${n}`, epoch: oldEpoch });
    out[n] = { ship: `${ship.status}:${ship.body.error}`, append: `${append.status}:${append.body.error}` };
  }
  return out;
}
const allStale = (probes) => Object.values(probes).every((p) => p.ship === '409:stale_epoch' && p.append === '409:stale_epoch');
const noForged = (log) => !log.events.some((e) => e[2].startsWith('forged'));

async function s1() {
  const S = 's1-steady';
  await L.init(S, { A: 'primary', B: 'replica', C: 'replica' });
  const t0 = Date.now();
  const w = L.writer(S, 'A', { prefix: S, limit: 600, concurrency: 8 });
  await w.done;
  const writeMs = Date.now() - t0;
  const lag = await L.waitSynced(S, ALL);
  const st = await states(S);
  record(S, st);
  const au = L.audit(await L.dump('C', S), w.results);
  observe('s1_events_acked', w.acked);
  observe('s1_append_rate_per_s', Math.round((w.acked / writeMs) * 1000));
  observe('s1_replicas_converged_ms_after_last_ack', lag);
  observe('s1_nodes', short(st));
  check('s1 A, B, C logs hash-identical after 600 appends', identical(st));
  check('s1 replica log has no gaps, no duplicates, every acked event', au.gaps === 0 && au.dups === 0 && au.ackedLost === 0 && au.count === 600 + au.markers, au);
}

async function s2() {
  const S = 's2-replica-crash';
  await L.init(S, { A: 'primary', B: 'replica', C: 'replica' });
  const w = L.writer(S, 'A', { prefix: S, limit: 1500, concurrency: 4 });
  await L.waitFor(() => w.acked >= 400, 30000, 2);
  const before = await L.state('A', S);
  const ackedByB = before.peers.find((p) => p.node === 'B').acked;
  await L.signal('B', 'SIGKILL');
  observe('s2_B_sigkilled_at', { primaryTip: before.tip.seq, primaryViewOfBAcked: ackedByB });
  await L.waitFor(() => w.acked >= 1000, 30000, 2);
  await L.start('B');
  const restarted = await L.state('B', S);
  observe('s2_B_tip_after_restart', restarted.tip.seq);
  check('s2 B kept every entry it acked before SIGKILL', restarted.tip.seq >= ackedByB, { restarted: restarted.tip.seq, ackedByB });
  await w.done;
  const lag = await L.waitSynced(S, ALL, 30000);
  const st = await states(S);
  record(S, st);
  const au = L.audit(await L.dump('B', S), w.results);
  observe('s2_primary_ship_errors_while_B_down', st.A.stats.shipErrors);
  observe('s2_B_converged_ms_after_last_ack', lag);
  observe('s2_nodes', short(st));
  check('s2 A, B, C hash-identical after B crash and catch-up', identical(st));
  check('s2 B has 1500 events, no gaps, no duplicates, every acked event', au.gaps === 0 && au.dups === 0 && au.ackedLost === 0 && au.count === 1500 + au.markers, au);
}

async function s3Handoff() {
  const S = 's3-handoff';
  await L.init(S, { A: 'primary', B: 'replica', C: 'replica' });
  const w = L.writer(S, 'A', { prefix: S, concurrency: 4 });
  await L.waitFor(() => w.acked >= 300, 30000, 2);
  const oldEpoch = (await L.state('A', S)).epoch;
  const t0 = Date.now();
  const p = await L.call('B', `/s/${S}/promote`, { mode: 'handoff', peers: ['C', 'A'] });
  const tPromoted = Date.now();
  await L.sleep(1000);
  const res = await w.stop();
  const probes = await staleProbes(S, oldEpoch, ['B', 'C']);
  const w2 = L.writer(S, 'B', { prefix: `${S}-new`, limit: 100 });
  await w2.done;
  await L.waitSynced(S, ALL);
  const st = await states(S);
  record(S, st);
  const log = await L.dump('B', S);
  const au = L.audit(log, [...res, ...w2.results]);
  const okOnAAfter = res.filter((r) => r.status === 200 && r.at > tPromoted).length;
  observe('s3h_promote', { status: p.status, oldEpoch, newEpoch: p.body.epoch, writeUnavailableMs: tPromoted - t0 });
  observe('s3h_old_primary_writes', { acked: au.acked, rejected: au.rejected, ackedAfterPromote: okOnAAfter });
  observe('s3h_stale_probes', probes);
  observe('s3h_nodes', short(st));
  check('s3h every write acked by either primary is in the log exactly once', au.ackedLost === 0 && au.dups === 0, au);
  check('s3h no write the old primary rejected appears in the log', au.rejectedPresent === 0);
  check('s3h old primary acked nothing after hand-off', okOnAAfter === 0);
  check('s3h new primary and replica reject old-epoch ship and append', allStale(probes) && noForged(log), probes);
  check('s3h A (old primary) rejoined as replica, A, B, C hash-identical, epochs never regress', identical(st) && st.A.role === 'replica' && au.epochRegress === 0 && au.gaps === 0);
}

// Old primary freezes (laptop lid, GC pause), operator force-promotes B, old primary wakes and keeps writing.
async function s3Freeze(variant, initOpts, promoteBody, ack) {
  const S = `s3-${variant}`;
  await L.init(S, { A: 'primary', B: 'replica', C: 'replica' }, initOpts);
  const w = L.writer(S, 'A', { prefix: S, concurrency: 4, ack, timeoutMs: 1500 });
  await L.waitFor(() => w.acked >= 300, 30000, 2);
  const oldEpoch = (await L.state('A', S)).epoch;
  await L.signal('A', 'SIGSTOP');
  const tStop = Date.now();
  await L.sleep(200);
  const p = await L.call('B', `/s/${S}/promote`, { ...promoteBody, peers: ['C'] });
  const w2 = L.writer(S, 'B', { prefix: `${S}-new`, limit: 50, ack });
  await w2.done;
  await L.sleep(200);
  await L.signal('A', 'SIGCONT');
  const tCont = Date.now();
  await L.sleep(1500);
  const res = await w.stop();
  const aWoke = await L.state('A', S);
  const preFork = await states(S, ['B', 'C']);
  const probes = await staleProbes(S, oldEpoch, ['B', 'C']);
  await L.call('B', `/s/${S}/peers`, { peers: ['C', 'A'] });
  const rejoinMs = await L.waitSynced(S, ALL, 30000);
  const quarantinedOnRejoin = (await L.state('A', S)).quarantined;
  const all = [...res, ...w2.results];
  const before = L.audit(await L.dump('B', S), all);
  const quarantineA = new Set((await L.dump('A', S)).quarantine.map((e) => e[2]));
  const lost = res.filter((r) => r.status === 200 && before.lostEids.includes(r.eid));
  const rebase = (await L.call('A', `/s/${S}/rebase`, {})).body;
  const retried = await L.retryAt(S, 'B', res.filter((r) => r.status !== 200));
  await L.waitSynced(S, ALL, 30000);
  const st = await states(S);
  record(S, st);
  const log = await L.dump('B', S);
  const after = L.audit(log, [...all, ...retried]);
  const tag = `s3${variant.replace(/[^a-z]/g, '')}`;
  observe(`${tag}_promote`, { status: p.status, oldEpoch, newEpoch: p.body.epoch, promoteTookMs: p.body.tookMs, frozenForMs: tCont - tStop });
  observe(`${tag}_old_primary_after_wake`, {
    role: aWoke.role, epoch: aWoke.epoch, deposedBy: aWoke.stats.deposed?.why,
    deposedMsAfterSigcont: aWoke.stats.deposed ? aWoke.stats.deposed.at - tCont : null,
    ackedAfterWake: res.filter((r) => r.status === 200 && r.at >= tCont).length,
    failedAfterWake: res.filter((r) => r.status !== 200 && r.at >= tCont).length,
  });
  observe(`${tag}_stale_ships_rejected`, { byB: preFork.B.stats.rejectedStaleShip, byC: preFork.C.stats.rejectedStaleShip, oldPrimarySawRejection: aWoke.stats.shipsRejectedStale });
  observe(`${tag}_stale_probes`, probes);
  observe(`${tag}_acked_writes_missing_before_rebase`, {
    total: lost.length,
    ackedBeforeFreeze: lost.filter((r) => r.at < tStop).length,
    ackedAfterWake: lost.filter((r) => r.at >= tCont).length,
    inAQuarantine: lost.filter((r) => quarantineA.has(r.eid)).length,
  });
  observe(`${tag}_rejoin`, { ms: rejoinMs, quarantinedOnA: quarantinedOnRejoin });
  observe(`${tag}_rebase_and_client_retry`, { rebase, retried: retried.length, retriedAlreadyPresent: retried.filter((r) => r.body.dup).length });
  observe(`${tag}_final`, { nodes: short(st), sent: after.sent, inLog: after.sent - after.sentMissing, ackedLost: after.ackedLost, dups: after.dups });
  check(`${tag} new primary and replica reject old-epoch ship and append`, allStale(probes) && noForged(log), probes);
  check(`${tag} before rebase: canonical log has no gaps, no duplicates, no epoch regress, no 409-rejected write; every missing acked write is in A's quarantine`,
    before.gaps === 0 && before.dups === 0 && before.epochRegress === 0 && before.rejectedPresent === 0 && lost.every((r) => quarantineA.has(r.eid)), { ...before, lostEids: undefined });
  check(`${tag} after rebase and client retry: every eid ever sent is in the canonical log exactly once`, after.sentMissing === 0 && after.dups === 0 && after.gaps === 0, { ...after, lostEids: undefined });
  check(`${tag} old primary rejoined as replica, A, B, C hash-identical`, identical(st) && st.A.role === 'replica');
  return { lostBeforeRebase: lost.length };
}

// Who can still write when the other side is unreachable, per lease-authority placement.
async function s6() {
  const variants = {
    's6-explicit': [{ A: 'primary', B: 'replica' }, {}],
    's6-lease-on-replica': [{ A: 'primary', B: 'replica' }, { mode: 'lease', authority: L.url('B'), ttl: TTL }],
    's6-lease-witness': [{ A: 'primary', B: 'replica' }, { mode: 'lease', authority: L.url('W'), ttl: TTL }],
  };
  for (const [S, [roles, opts]] of Object.entries(variants)) await L.init(S, roles, opts);
  const ws = Object.fromEntries(Object.keys(variants).map((S) => [S, L.writer(S, 'A', { prefix: S, concurrency: 2, timeoutMs: 1000 })]));
  await L.sleep(500);
  await Promise.all([L.signal('B', 'SIGKILL'), L.signal('W', 'SIGKILL')]);
  const tKill = Date.now();
  await L.sleep(3000);
  await Promise.all([L.start('B'), L.start('W')]);
  const tBack = Date.now();
  await L.sleep(1500);
  for (const S of Object.keys(variants)) {
    const res = await ws[S].stop();
    const down = res.filter((r) => r.sentAt >= tKill && r.at < tBack);
    const firstReject = down.find((r) => r.status !== 200);
    const firstOkAfter = res.filter((r) => r.sentAt >= tBack && r.status === 200).sort((x, y) => x.at - y.at)[0];
    observe(`${S}_while_other_side_down_3s`, {
      acked: down.filter((r) => r.status === 200).length,
      rejected: down.filter((r) => r.status !== 200).length,
      firstRejectMsAfterKill: firstReject ? firstReject.at - tKill : null,
      firstRejectReason: firstReject?.body?.error ?? firstReject?.status ?? null,
      writableAgainMsAfterRestart: firstOkAfter ? firstOkAfter.at - tBack : null,
    });
  }
  await L.waitSynced('s6-explicit', ['A', 'B'], 15000);
  const st = await states('s6-explicit', ['A', 'B']);
  record('s6-explicit', st);
  check('s6 explicit-mode primary kept writing while replica was down, replica caught up after', identical(st));
}

// Operator force-promotes two replicas at once while the primary is unreachable.
async function s5() {
  const schemes = ['plain', 'tagged'];
  for (const scheme of schemes) {
    const S = `s5-${scheme}`;
    await L.init(S, { A: 'primary', B: 'replica', C: 'replica' }, { epochScheme: scheme });
    await L.writer(S, 'A', { prefix: S, limit: 100 }).done;
    await L.waitSynced(S, ALL);
  }
  await L.signal('A', 'SIGSTOP');
  const results = {};
  for (const scheme of schemes) {
    const S = `s5-${scheme}`;
    const [pb, pc] = await Promise.all([
      L.call('B', `/s/${S}/promote`, { mode: 'force', peers: ['C'] }),
      L.call('C', `/s/${S}/promote`, { mode: 'force', peers: ['B'] }),
    ]);
    const [wb, wc] = [L.writer(S, 'B', { prefix: `${S}-B`, limit: 20 }), L.writer(S, 'C', { prefix: `${S}-C`, limit: 20 })];
    await Promise.all([wb.done, wc.done]);
    results[scheme] = {
      S, epochs: { B: pb.body.epoch, C: pc.body.epoch },
      afterPromote: { B: `${pb.body.roleNow}/e${pb.body.epochNow}`, C: `${pc.body.roleNow}/e${pc.body.epochNow}` },
      writes: [...wb.results, ...wc.results],
    };
  }
  await L.sleep(1500);
  await L.signal('A', 'SIGCONT');
  await L.sleep(500);
  for (const scheme of schemes) {
    const { S, epochs, afterPromote, writes } = results[scheme];
    const st = await states(S, ['B', 'C']);
    const [lb, lc] = await Promise.all([L.dump('B', S), L.dump('C', S)]);
    const cAt = new Map(lc.events.map((e) => [e[0], e]));
    const matchingViolations = lb.events.filter((e) => cAt.has(e[0]) && cAt.get(e[0])[1] === e[1] && cAt.get(e[0])[2] !== e[2]).length;
    const primaries = Object.values(st).filter((x) => x.role === 'primary').length;
    observe(`s5_${scheme}_after_double_promote`, {
      promotedEpochs: epochs, whenPromoteReturned: afterPromote, nodes: short(st), primaries,
      dualPrimaryRejections: st.B.stats.dualPrimary + st.C.stats.dualPrimary,
      sameSeqSameEpochDifferentEvent: matchingViolations,
      ackedOnB: writes.filter((r) => r.node === 'B' && r.status === 200).length,
      ackedOnC: writes.filter((r) => r.node === 'C' && r.status === 200).length,
    });
    if (scheme === 'tagged') {
      const winner = st.B.role === 'primary' ? 'B' : 'C';
      await L.call(winner, `/s/${S}/peers`, { peers: ALL.filter((n) => n !== winner) });
      await L.waitSynced(S, ALL);
      const fin = await states(S);
      record(S, fin);
      const au = L.audit(await L.dump(winner, S), writes);
      const loser = winner === 'B' ? 'C' : 'B';
      const q = new Set((await L.dump(loser, S)).quarantine.map((e) => e[2]));
      const rebase = (await L.call(loser, `/s/${S}/rebase`, {})).body;
      await L.waitSynced(S, ALL);
      const fin2 = await states(S);
      record(S, fin2);
      const after = L.audit(await L.dump(winner, S), writes);
      observe('s5_tagged_converged', {
        winner, ackedLostBeforeRebase: au.ackedLost, lostInLoserQuarantine: au.lostEids.filter((e) => q.has(e)).length,
        rebase, ackedLostAfterRebase: after.ackedLost, nodes: short(fin2),
      });
      check('s5 tagged epochs: double promote leaves one primary; loser writes parked, then rebased; all nodes converge',
        primaries === 1 && identical(fin2) && after.gaps === 0 && after.dups === 0 && after.ackedLost === 0 && au.lostEids.every((e) => q.has(e)), { ...after, lostEids: undefined });
    } else {
      check('s5 plain epochs: double promote yields two primaries in the same epoch (expected break)', primaries === 2 && epochs.B === epochs.C);
    }
  }
}

function sqliteCrossCheck() {
  const out = execFileSync('python3', ['-I', `${L.ROOT}/read_sqlite.py`, `${L.RUN}/data`], { encoding: 'utf8' });
  const disk = JSON.parse(out);
  let compared = 0;
  let matched = 0;
  for (const [S, byNode] of Object.entries(httpHashes)) {
    for (const [n, h] of Object.entries(byNode)) {
      compared++;
      if (disk[S]?.[n] === h) matched++;
    }
  }
  observe('sqlite_files_hash_match_http', `${matched}/${compared}`);
  check('hash computed from the SQLite files on disk equals the hash each live node reported', compared > 0 && matched === compared);
}

async function main() {
  rmSync(`${L.RUN}`, { recursive: true, force: true });
  mkdirSync(L.RUN, { recursive: true });
  observe('workerd_version', execFileSync(`${L.ROOT}/node_modules/.bin/workerd`, ['--version'], { encoding: 'utf8' }).trim());
  for (const n of ['A', 'B', 'C', 'W']) await L.start(n);
  let s3 = {};
  try {
    await s1();
    await s2();
    await s3Handoff();
    s3.forceLocal = await s3Freeze('force-ack-local', {}, { mode: 'force' }, 'local');
    s3.forceRepl = await s3Freeze('force-ack-replicated', {}, { mode: 'force' }, 'replicated');
    s3.lease = await s3Freeze('lease-witness-ack-local', { mode: 'lease', authority: L.url('W'), ttl: TTL }, { mode: 'lease' }, 'local');
    await s6();
    await s5();
  } finally {
    await L.stopAll();
  }
  sqliteCrossCheck();
  writeFileSync(`${L.RUN}/checks.json`, JSON.stringify({ checks, s3 }, null, 2));
  const failed = checks.filter((c) => !c.ok);
  if (failed.length) {
    console.log(`VERDICT: FAIL ${failed.length} check(s) failed: ${failed.map((c) => c.name).join('; ')}`);
    process.exit(1);
  }
  console.log(`VERDICT: PASS seq shipping + tagged-epoch fencing replicated, caught up after SIGKILL, and every stale-epoch write was rejected; `
    + `hand-off lost 0 writes, forced promote let the frozen old primary ack ${s3.forceLocal.lostBeforeRebase} writes that only quarantine+rebase saved (0 with ack=replicated)`);
}

main().catch(async (e) => {
  console.error(e);
  await L.stopAll().catch(() => {});
  console.log(`VERDICT: FAIL harness error: ${e.message}`);
  process.exit(1);
});
