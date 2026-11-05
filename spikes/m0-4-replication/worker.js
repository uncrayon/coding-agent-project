const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BATCH = 256;
const EPOCH_TAG = 16;

export default {
  async fetch(req, env) {
    const [, kind, name] = new URL(req.url).pathname.split('/');
    if (kind === 's') return env.SESSION.get(env.SESSION.idFromName(name)).fetch(req);
    if (kind === 'lease') return env.LEASE.get(env.LEASE.idFromName(name)).fetch(req);
    if (kind === 'health') return json({ node: env.NODE, ok: true });
    return json({ error: 'not_found' }, 404);
  },
};

async function post(url, body, timeoutMs = 1000) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: res.status, body: await res.json() };
}

export class SessionDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events(
      seq INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, ts INTEGER NOT NULL,
      type TEXT NOT NULL, payload TEXT NOT NULL, eid TEXT NOT NULL UNIQUE)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS quarantine(
      seq INTEGER, epoch INTEGER, ts INTEGER, type TEXT, payload TEXT, eid TEXT,
      displaced_by_epoch INTEGER, at INTEGER, rebased INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    const row = this.sql.exec(`SELECT v FROM meta WHERE k = 'state'`).toArray()[0];
    this.s = row ? JSON.parse(row.v) : null;
    this.chains = {};
  }

  save() {
    this.sql.exec(`INSERT OR REPLACE INTO meta(k, v) VALUES ('state', ?)`, JSON.stringify(this.s));
  }

  tip() {
    const r = this.sql.exec(`SELECT seq, epoch FROM events ORDER BY seq DESC LIMIT 1`).toArray()[0];
    return r ? { seq: r.seq, epoch: r.epoch } : { seq: 0, epoch: 0 };
  }

  epochAt(seq) {
    if (seq === 0) return 0;
    const r = this.sql.exec(`SELECT epoch FROM events WHERE seq = ?`, seq).toArray()[0];
    return r ? r.epoch : undefined;
  }

  url(node) {
    return this.s.nodes[node];
  }

  nextEpoch() {
    const seen = this.s.epoch;
    if (this.s.epochScheme === 'plain') return seen + 1;
    return (Math.floor(seen / EPOCH_TAG) + 1) * EPOCH_TAG + this.s.nodeIndex;
  }

  // The only place a node learns of a newer epoch. A primary that sees one is deposed.
  adopt(epoch, primary, why) {
    const s = this.s;
    if (epoch <= s.epoch) return;
    if (s.role === 'primary' || s.role === 'draining') {
      s.role = 'replica';
      s.stats.deposed = { why, at: Date.now(), byEpoch: epoch };
    }
    s.epoch = epoch;
    s.primary = primary ?? null;
    this.save();
  }

  // The first entry of every epoch is a marker written by its primary (Raft's no-op entry):
  // shipping it fences every replica, and it conflicts with any divergent tail at that seq.
  becomePrimary(epoch, peers) {
    const s = this.s;
    const seq = this.tip().seq + 1;
    s.role = 'primary';
    s.epoch = epoch;
    s.primary = s.node;
    s.peers = peers.map((node) => ({ node, next: seq, acked: 0 }));
    s.stats.promotedAt = Date.now();
    this.sql.exec(
      `INSERT INTO events(seq, epoch, ts, type, payload, eid) VALUES (?, ?, ?, 'epoch', ?, ?)`,
      seq, epoch, Date.now(), JSON.stringify({ epoch, primary: s.node }), `epoch:${epoch}:${s.node}`,
    );
    this.save();
  }

  async kick(at = Date.now()) {
    await this.ctx.storage.setAlarm(at);
  }

  async fetch(req) {
    const op = new URL(req.url).pathname.split('/')[3];
    const body = req.method === 'POST' ? await req.json() : {};
    if (op === 'init') return this.init(body);
    if (!this.s) return json({ error: 'uninitialized' }, 409);
    const handler = {
      append: () => this.append(body),
      ship: () => this.ship(body),
      promote: () => this.promote(body),
      handoff: () => this.handoff(body),
      peers: () => this.setPeers(body),
      rebase: () => this.rebase(),
      state: () => this.state(),
      dump: () => this.dump(),
    }[op];
    return handler ? handler() : json({ error: 'unknown_op', op }, 404);
  }

  async init(b) {
    if (this.s) return json({ error: 'already_initialized', state: this.s }, 409);
    this.s = {
      session: b.session,
      node: b.node,
      nodeIndex: b.nodeIndex,
      nodes: b.nodes,
      role: 'replica',
      epoch: 0,
      primary: b.primary ?? null,
      peers: [],
      mode: b.mode ?? 'explicit',
      authority: b.authority ?? null,
      ttl: b.ttl ?? 1500,
      leaseRenewedAt: 0,
      leaseValidUntil: 0,
      epochScheme: b.epochScheme ?? 'tagged',
      stats: {
        appended: 0, rejectedStaleShip: 0, rejectedStaleAppend: 0, dualPrimary: 0,
        shipsRejectedStale: 0, shipErrors: 0, mismatches: 0, quarantined: 0,
        matchingViolations: 0, leaseRenewErrors: 0,
      },
    };
    this.save();
    if (b.role === 'primary') {
      if (this.s.mode === 'lease') {
        const r = await this.acquireLease();
        if (!r.ok) return json({ error: 'lease_not_granted', detail: r }, 409);
      } else {
        this.becomePrimary(this.nextEpoch(), b.peers ?? []);
      }
      this.s.peers = (b.peers ?? []).map((node) => ({ node, next: 1, acked: 0 }));
      this.save();
      await this.kick();
    }
    return json({ ok: true, role: this.s.role, epoch: this.s.epoch });
  }

  async append(b) {
    const s = this.s;
    if (b.epoch !== undefined) {
      if (b.epoch > s.epoch) this.adopt(b.epoch, null, 'client_saw_newer_epoch');
      if (b.epoch < s.epoch) {
        s.stats.rejectedStaleAppend++;
        this.save();
        return json({ error: 'stale_epoch', epoch: s.epoch, primary: s.primary }, 409);
      }
    }
    if (s.role !== 'primary') {
      return json({ error: 'not_primary', role: s.role, epoch: s.epoch, primary: s.primary }, 409);
    }
    if (s.mode === 'lease' && Date.now() >= s.leaseValidUntil) {
      const r = await this.acquireLease();
      if (!r.ok) return json({ error: r.error, epoch: s.epoch }, r.status);
      if (s.role !== 'primary') return json({ error: 'not_primary', epoch: s.epoch }, 409);
    }
    const dup = this.sql.exec(`SELECT seq, epoch FROM events WHERE eid = ?`, b.eid).toArray()[0];
    if (dup) return json({ seq: dup.seq, epoch: dup.epoch, dup: true });
    const seq = this.tip().seq + 1;
    const epoch = s.epoch;
    this.sql.exec(
      `INSERT INTO events(seq, epoch, ts, type, payload, eid) VALUES (?, ?, ?, ?, ?, ?)`,
      seq, epoch, Date.now(), b.type, JSON.stringify(b.payload ?? null), b.eid,
    );
    s.stats.appended++;
    this.save();
    if (b.ack !== 'replicated') {
      await this.kick();
      return json({ seq, epoch });
    }
    await Promise.all(s.peers.map((p) => this.shipPeer(p.node)));
    if (s.role !== 'primary' || s.epoch !== epoch) {
      return json({ error: 'outcome_unknown_deposed', seq, epoch: s.epoch }, 503);
    }
    const lagging = s.peers.filter((p) => p.acked < seq).map((p) => p.node);
    if (lagging.length) {
      await this.kick(Date.now() + 200);
      return json({ error: 'not_replicated', seq, lagging }, 503);
    }
    return json({ seq, epoch });
  }

  // Receiver side of log shipping: fence by epoch, then the prev-entry consistency check.
  ship(b) {
    const s = this.s;
    if (b.epoch < s.epoch) {
      s.stats.rejectedStaleShip++;
      this.save();
      return json({ error: 'stale_epoch', epoch: s.epoch, primary: s.primary }, 409);
    }
    if (b.epoch === s.epoch && s.primary && s.primary !== b.from) {
      s.stats.dualPrimary++;
      this.save();
      return json({ error: 'dual_primary', epoch: s.epoch, primary: s.primary }, 409);
    }
    if (b.epoch > s.epoch) this.adopt(b.epoch, b.from, `ship_from_${b.from}`);
    if (!s.primary) s.primary = b.from;

    if (b.prevSeq > 0) {
      const e = this.epochAt(b.prevSeq);
      if (e === undefined) return json({ error: 'mismatch', hintNext: this.tip().seq + 1 }, 409);
      if (e !== b.prevEpoch) {
        const first = this.sql.exec(`SELECT MIN(seq) AS m FROM events WHERE epoch = ?`, e).one().m;
        s.stats.mismatches++;
        this.save();
        return json({ error: 'mismatch', hintNext: first, conflictEpoch: e }, 409);
      }
    }
    for (const en of b.entries) {
      const ex = this.sql.exec(`SELECT epoch, eid, payload FROM events WHERE seq = ?`, en.seq).toArray()[0];
      if (ex && ex.epoch === en.epoch) {
        if (ex.eid !== en.eid || ex.payload !== en.payload) s.stats.matchingViolations++;
        continue;
      }
      if (ex) {
        const n = this.sql.exec(`SELECT COUNT(*) AS n FROM events WHERE seq >= ?`, en.seq).one().n;
        this.sql.exec(
          `INSERT INTO quarantine(seq, epoch, ts, type, payload, eid, displaced_by_epoch, at)
           SELECT seq, epoch, ts, type, payload, eid, ?, ? FROM events WHERE seq >= ?`,
          en.epoch, Date.now(), en.seq,
        );
        this.sql.exec(`DELETE FROM events WHERE seq >= ?`, en.seq);
        s.stats.quarantined += n;
      }
      this.sql.exec(
        `INSERT INTO events(seq, epoch, ts, type, payload, eid) VALUES (?, ?, ?, ?, ?, ?)`,
        en.seq, en.epoch, en.ts, en.type, en.payload, en.eid,
      );
    }
    this.save();
    return json({ ok: true, tip: this.tip().seq, epoch: s.epoch });
  }

  shipPeer(node) {
    const run = (this.chains[node] ?? Promise.resolve()).then(() => this.shipPeerOnce(node));
    this.chains[node] = run.catch(() => {});
    return run;
  }

  async shipPeerOnce(node) {
    const s = this.s;
    for (let round = 0; round < 64; round++) {
      if (s.role !== 'primary' && s.role !== 'draining') return 'deposed';
      const p = s.peers.find((x) => x.node === node);
      if (!p) return 'caught_up';
      const tip = this.tip().seq;
      if (p.acked === tip) return 'caught_up';
      p.next = Math.min(p.next, tip + 1);
      const prevSeq = p.next - 1;
      const entries = this.sql
        .exec(`SELECT seq, epoch, ts, type, payload, eid FROM events WHERE seq >= ? ORDER BY seq LIMIT ?`, p.next, BATCH)
        .toArray();
      let r;
      try {
        r = await post(`${this.url(node)}/s/${s.session}/ship`, {
          from: s.node, epoch: s.epoch, prevSeq, prevEpoch: this.epochAt(prevSeq), entries,
        });
      } catch {
        s.stats.shipErrors++;
        return 'error';
      }
      if (r.body.error === 'stale_epoch') {
        s.stats.shipsRejectedStale++;
        this.adopt(r.body.epoch, r.body.primary, `ship_rejected_by_${node}`);
        return 'deposed';
      }
      if (r.body.error === 'mismatch') {
        let n = r.body.hintNext;
        if (r.body.conflictEpoch !== undefined) {
          const last = this.sql.exec(`SELECT MAX(seq) AS m FROM events WHERE epoch = ?`, r.body.conflictEpoch).one().m;
          if (last !== null) n = last + 1;
        }
        p.next = Math.max(1, Math.min(n, prevSeq));
        continue;
      }
      if (r.body.error) {
        s.stats.shipErrors++;
        s.stats.lastShipError = r.body.error;
        this.save();
        return 'error';
      }
      p.acked = prevSeq + entries.length;
      p.next = p.acked + 1;
      this.save();
    }
    return 'lagging';
  }

  async alarm() {
    const s = this.s;
    if (!s || (s.role !== 'primary' && s.role !== 'draining')) return;
    let next = null;
    const at = (t) => { next = next === null ? t : Math.min(next, t); };
    let hadError = false;
    for (const p of [...s.peers]) {
      const r = await this.shipPeer(p.node);
      if (r === 'deposed') return;
      if (r === 'error') hadError = true;
    }
    const tip = this.tip().seq;
    if (s.peers.some((p) => p.acked < tip)) at(Date.now() + (hadError ? 200 : 0));
    if (s.mode === 'lease' && s.role === 'primary') {
      const renewAt = s.leaseRenewedAt + s.ttl / 3;
      if (Date.now() >= renewAt) await this.acquireLease();
      if (s.role === 'primary') at(Math.max(Date.now() + 50, s.leaseRenewedAt + s.ttl / 3));
    }
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  async acquireLease() {
    const s = this.s;
    const t0 = Date.now();
    let r;
    try {
      r = await post(`${s.authority}/lease/${s.session}/acquire`, { node: s.node, epoch: s.epoch || undefined, ttl: s.ttl });
    } catch {
      s.stats.leaseRenewErrors++;
      this.save();
      return { ok: false, status: 503, error: 'authority_unreachable' };
    }
    if (r.body.granted) {
      if (s.role !== 'primary') this.becomePrimary(r.body.epoch, s.peers.map((p) => p.node));
      s.leaseRenewedAt = t0;
      s.leaseValidUntil = t0 + s.ttl - s.ttl / 5;
      this.save();
      return { ok: true, epoch: r.body.epoch };
    }
    this.adopt(r.body.epoch, r.body.holder, 'lease_held_by_other');
    return { ok: false, status: 409, error: 'lease_held_by_other', expiresIn: r.body.expiresIn, epoch: r.body.epoch };
  }

  async promote(b) {
    const s = this.s;
    if (s.role === 'primary') return json({ ok: true, epoch: s.epoch, already: true });
    const t0 = Date.now();
    if (b.mode === 'force') {
      this.becomePrimary(this.nextEpoch(), b.peers);
    } else if (b.mode === 'handoff') {
      const newEpoch = this.nextEpoch();
      let r;
      try {
        r = await post(`${this.url(s.primary)}/s/${s.session}/handoff`, { to: s.node, newEpoch }, 10000);
      } catch (e) {
        return json({ error: 'old_primary_unreachable', detail: String(e) }, 503);
      }
      if (r.status !== 200) return json({ error: 'handoff_refused', detail: r.body }, 409);
      const mine = this.tip();
      if (mine.seq !== r.body.tip.seq || mine.epoch !== r.body.tip.epoch) {
        return json({ error: 'not_caught_up', mine, theirs: r.body.tip }, 409);
      }
      this.becomePrimary(newEpoch, b.peers);
    } else if (b.mode === 'lease') {
      s.peers = b.peers.map((node) => ({ node, next: this.tip().seq + 1, acked: 0 }));
      const deadline = Date.now() + s.ttl * 3 + 2000;
      for (;;) {
        const r = await this.acquireLease();
        if (r.ok) break;
        if (Date.now() > deadline) return json({ error: 'lease_not_granted', detail: r }, 503);
        await sleep(Math.min(Math.max(r.expiresIn ?? 100, 20), 200));
      }
    } else {
      return json({ error: 'bad_mode' }, 400);
    }
    const took = s.epoch;
    await Promise.all(s.peers.map((p) => this.shipPeer(p.node)));
    await this.kick();
    return json({ ok: true, epoch: took, roleNow: s.role, epochNow: s.epoch, tip: this.tip(), tookMs: Date.now() - t0 });
  }

  // Old-primary side of a planned hand-off: stop taking writes, drain to the successor, step down.
  async handoff(b) {
    const s = this.s;
    if (s.role === 'replica' && s.primary === b.to && s.epoch === b.newEpoch) {
      return json({ ok: true, tip: this.tip(), idempotent: true });
    }
    if (s.role !== 'primary') return json({ error: 'not_primary', role: s.role, epoch: s.epoch }, 409);
    if (b.newEpoch <= s.epoch) return json({ error: 'epoch_not_newer', epoch: s.epoch }, 409);
    s.role = 'draining';
    if (!s.peers.some((p) => p.node === b.to)) s.peers.push({ node: b.to, next: 1, acked: 0 });
    this.save();
    for (let i = 0; i < 50; i++) {
      const r = await this.shipPeer(b.to);
      if (r === 'caught_up') break;
      if (r === 'deposed') return json({ error: 'deposed_during_handoff', epoch: s.epoch }, 409);
      if (r === 'error') await sleep(100);
    }
    const tip = this.tip();
    if (s.peers.find((p) => p.node === b.to).acked !== tip.seq) {
      s.role = 'primary';
      this.save();
      return json({ error: 'drain_incomplete' }, 503);
    }
    s.role = 'replica';
    s.epoch = b.newEpoch;
    s.primary = b.to;
    s.stats.handedOffAt = Date.now();
    this.save();
    return json({ ok: true, tip });
  }

  // A deposed node re-appends its quarantined events to the current primary. The eid makes it idempotent.
  async rebase() {
    const s = this.s;
    const rows = this.sql
      .exec(`SELECT rowid, type, payload, eid FROM quarantine WHERE rebased IS NULL AND type != 'epoch' ORDER BY at, seq`)
      .toArray();
    const out = { appended: 0, alreadyPresent: 0, failed: 0 };
    for (const r of rows) {
      let res;
      try {
        res = await post(`${this.url(s.primary)}/s/${s.session}/append`, {
          type: r.type, payload: JSON.parse(r.payload), eid: r.eid, epoch: s.epoch,
        });
      } catch {
        out.failed++;
        break;
      }
      if (res.status !== 200) {
        out.failed++;
        out.lastError = res.body.error;
        break;
      }
      this.sql.exec(`UPDATE quarantine SET rebased = ? WHERE rowid = ?`, res.body.seq, r.rowid);
      if (res.body.dup) out.alreadyPresent++;
      else out.appended++;
    }
    return json(out);
  }

  async setPeers(b) {
    const next = this.tip().seq + 1;
    this.s.peers = b.peers.map((node) => this.s.peers.find((p) => p.node === node) ?? { node, next, acked: 0 });
    this.save();
    if (this.s.role === 'primary') await this.kick();
    return json({ ok: true, peers: this.s.peers });
  }

  async hash() {
    let text = '';
    for (const r of this.sql.exec(`SELECT seq, epoch, ts, type, payload, eid FROM events ORDER BY seq`)) {
      text += `${r.seq}|${r.epoch}|${r.ts}|${r.type}|${r.eid}|${r.payload}\n`;
    }
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
  }

  async state() {
    const s = this.s;
    const count = this.sql.exec(`SELECT COUNT(*) AS n FROM events`).one().n;
    const quarantined = this.sql.exec(`SELECT COUNT(*) AS n FROM quarantine`).one().n;
    return json({
      node: s.node, role: s.role, epoch: s.epoch, primary: s.primary, tip: this.tip(), count, quarantined,
      hash: await this.hash(), peers: s.peers, stats: s.stats,
    });
  }

  dump() {
    const events = this.sql.exec(`SELECT seq, epoch, eid, type FROM events ORDER BY seq`).toArray().map((r) => [r.seq, r.epoch, r.eid, r.type]);
    const quarantine = this.sql.exec(`SELECT seq, epoch, eid FROM quarantine ORDER BY seq`).toArray().map((r) => [r.seq, r.epoch, r.eid]);
    return json({ events, quarantine });
  }
}

export class LeaseDO {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS lease(id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER, holder TEXT, expires INTEGER)`);
  }

  async fetch(req) {
    const op = new URL(req.url).pathname.split('/')[3];
    const l = this.sql.exec(`SELECT epoch, holder, expires FROM lease WHERE id = 1`).toArray()[0] ?? { epoch: 0, holder: null, expires: 0 };
    if (op !== 'acquire') return json(l);
    const b = await req.json();
    const now = Date.now();
    if (l.holder === b.node && (b.epoch === undefined || b.epoch === l.epoch)) {
      l.expires = now + b.ttl;
    } else if (!l.holder || now >= l.expires) {
      l.epoch += 1;
      l.holder = b.node;
      l.expires = now + b.ttl;
    } else {
      return json({ granted: false, epoch: l.epoch, holder: l.holder, expiresIn: l.expires - now }, 409);
    }
    this.sql.exec(`INSERT OR REPLACE INTO lease(id, epoch, holder, expires) VALUES (1, ?, ?, ?)`, l.epoch, l.holder, l.expires);
    return json({ granted: true, epoch: l.epoch, holder: l.holder, expiresIn: b.ttl });
  }
}
