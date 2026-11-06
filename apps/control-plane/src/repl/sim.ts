// The seeded simulation of R2 runs the real capture and apply code over `node:sqlite`; this adapter
// gives a `DatabaseSync` the `SqlStorage` slice replication uses.
import type { CpId, CpLink, CpMember, Epoch, ReplClass, ResendCmd, ResendReply } from "@alethio/protocol";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Sql } from "./capture.ts";
import { migrateReplicated } from "./hooks.ts";
import { ReplObject, type Self, type Store } from "./object.ts";
import type { Net, Reply } from "./outbound.ts";
import { Replicator } from "./transport.ts";

const toNode = (v: SqlValue): SqlValue | Uint8Array => (v instanceof ArrayBuffer ? new Uint8Array(v) : v);
const fromNode = (v: unknown): SqlValue => (v instanceof Uint8Array ? (v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer) : (v as SqlValue));

export function nodeSql(db: DatabaseSync): Sql {
  // Preparing on every call was most of the simulation's run time; SQLite re-prepares a cached
  // statement itself when the schema under it changes.
  const prepared = new Map<string, StatementSync>();
  return {
    exec<T>(query: string, ...bindings: SqlValue[]) {
      let stmt = prepared.get(query);
      if (!stmt) prepared.set(query, (stmt = db.prepare(query)));
      const args = bindings.map(toNode) as never[];
      let rows: T[];
      if (stmt.columns().length) {
        const all = stmt.all(...args) as Record<string, unknown>[];
        for (const r of all) for (const k in r) if (r[k] instanceof Uint8Array) r[k] = fromNode(r[k]);
        rows = all as T[];
      } else {
        stmt.run(...args);
        rows = [];
      }
      return { toArray: () => rows };
    },
  };
}

export function nodeStore(db: DatabaseSync): Store {
  let depth = 0;
  return {
    sql: nodeSql(db),
    tx<T>(fn: () => T): T {
      const name = `sp${depth++}`;
      db.exec(`SAVEPOINT ${name}`);
      try {
        const out = fn();
        db.exec(`RELEASE ${name}`);
        return out;
      } catch (e) {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        throw e;
      } finally {
        depth--;
      }
    },
  };
}

export function memoryDb(): DatabaseSync {
  return new DatabaseSync(":memory:");
}

/** A replicated object over an in-memory database, migrated exactly as a Durable Object is. */
export function simObject(cls: ReplClass, self: Self | null, steps: string[][], now: () => number = Date.now): ReplObject {
  const store = nodeStore(memoryDb());
  migrateReplicated(store.sql as unknown as SqlStorage, steps, cls);
  return new ReplObject(store, cls, self, now);
}

// ---------- the seeded simulation (R2) ----------


const SIM_STEPS = [["CREATE TABLE events(seq INTEGER PRIMARY KEY, eid TEXT NOT NULL)", "CREATE INDEX events_eid ON events(eid)"]];
const TICK_MS = 200;
const STEP_MS = 50;

export function prng(seed: number): (n: number) => number {
  let s = (seed * 2654435761) >>> 0 || 1;
  return (n: number) => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s % n;
  };
}

interface Msg {
  from: CpId;
  to: CpId;
  path: string;
  body: unknown;
  /** "request": not yet at `to`; "reply": answered, waiting for `from` to run. */
  phase: "request" | "reply";
  reply: Reply | null;
  resolve(r: Reply): void;
}

interface Dep {
  cp: CpId;
  objects: Map<string, { obj: ReplObject; repl: Replicator }>;
  paused: boolean;
  dueAt: number;
}

export interface SimOptions {
  seed: number;
  steps: number;
  objects?: number;
  /** Mint epochs without the deployment index (the negative check). */
  untagged?: boolean;
  /** Only user-wide hand-offs, probing writability on every step (the fence check). */
  fence?: boolean;
}

export interface SimResult {
  violations: string[];
  handoffs: number;
  forces: number;
  doubleForces: number;
  acked: number;
}

/** Three deployments replicating `objects` objects over a seeded, lossy, pausable network. */
export class Sim {
  readonly o: SimOptions;
  readonly rand: (n: number) => number;
  clock = 0;
  deps: Dep[] = [];
  msgs: Msg[] = [];
  members: CpMember[];
  links: CpLink[];
  names: string[];
  violations: string[] = [];
  /** eid -> how it was acked; replicated acks must survive any later primary. */
  acked = new Map<string, "local" | "replicated">();
  /** epoch -> the deployment that held it as primary. */
  epochHolder = new Map<string, CpId>();
  stats = { handoffs: 0, forces: 0, doubleForces: 0 };
  dropRate = 8;
  /**
   * Two promotions from the same epoch (two forces, or a force racing a hand-off): the loser's
   * replicated acks come back only by resend, so DurableAck is checked at convergence instead.
   */
  doubleForced = false;
  private successors = new Set<string>();
  private seq = 0;

  constructor(o: SimOptions) {
    this.o = o;
    this.rand = prng(o.seed);
    const cps = ["a", "b", "c"] as CpId[];
    this.members = cps.map((cp, i) => ({ cp, index: (i + 1) as CpMember["index"], url: `sim://${cp}`, sync: cp === "b" }));
    this.links = [];
    // One seed in three drops a→c, so c pulls from a; a deposed a then reaches only b.
    const missing = this.rand(3) === 0 ? ["a", "c"] : null;
    for (const f of cps) for (const t of cps) if (f !== t && !(missing && missing[0] === f && missing[1] === t && f !== t)) this.links.push({ from: f, to: t, url: `sim://${t}`, checked_at: "2026-11-05T00:00:00.000Z" });
    this.names = Array.from({ length: o.objects ?? 1 }, (_, i) => `obj:${i}`);
    for (const cp of cps) {
      const dep: Dep = { cp, objects: new Map(), paused: false, dueAt: 0 };
      for (const name of this.names) {
        const self = { cp, index: o.untagged ? 0 : this.members.find((m) => m.cp === cp)!.index, url: `sim://${cp}` };
        const obj = simObject("TopicDO", self, SIM_STEPS, () => this.clock);
        const repl = new Replicator(obj, this.net(cp), { tickMs: TICK_MS, secret: null, schedule: (at) => (dep.dueAt = Math.min(dep.dueAt, at ?? Infinity)) });
        dep.objects.set(name, { obj, repl });
      }
      this.deps.push(dep);
    }
    for (const dep of this.deps)
      for (const name of this.names) {
        const { obj } = dep.objects.get(name)!;
        obj.store.tx(() => stateSetName(obj, name));
        obj.store.tx(() => obj.attach({ name: name as never, primary: "a" as CpId, userEpoch: (o.untagged ? 16 : 17) as Epoch, members: this.members, links: this.links }));
      }
    for (const name of this.names) this.write(this.dep("a"), name);
  }

  dep(cp: string): Dep {
    return this.deps.find((d) => d.cp === cp)!;
  }

  private net(from: CpId): Net {
    return {
      send: (url, path, body) =>
        new Promise<Reply>((resolve) => {
          const to = url.slice("sim://".length) as CpId;
          this.msgs.push({ from, to, path, body: JSON.parse(JSON.stringify(body)), phase: "request", reply: null, resolve });
        }),
    };
  }

  /** Answers one request at `to`, the way routes.ts would. */
  private serve(m: Msg): Reply {
    const [, , , rawName, op] = m.path.split("/");
    const name = decodeURIComponent(rawName!);
    const target = this.dep(m.to).objects.get(name);
    if (!target) return { status: 404, body: "no object" };
    if (op === "resend") return { status: 200, body: this.resend(m.to, name, (m.body as { cmd: ResendCmd }).cmd) };
    return { status: 200, body: syncRpc(target.repl, op!, m.body) };
  }

  private resend(cp: CpId, name: string, cmd: ResendCmd): ResendReply {
    const { obj } = this.dep(cp).objects.get(name)!;
    if (obj.view().role !== "primary") return { ok: false, reason: "not_primary", detail: obj.view().role };
    if (obj.hasCmd(cmd)) return { ok: true, outcome: "already_present" };
    this.append(obj, (cmd as unknown as { args: { eid: string } }).args.eid);
    return { ok: true, outcome: "applied" };
  }

  /** The object's one public write: idempotent by eid, like SessionDO.append. */
  append(obj: ReplObject, eid: string): number | null {
    if (obj.writable()) return null;
    return obj.store.tx(() => {
      if (!obj.sql.exec("SELECT 1 FROM events WHERE eid = ?", eid).toArray().length) {
        const n = obj.sql.exec<{ n: number }>("SELECT coalesce(max(seq), 0) + 1 AS n FROM events").toArray()[0]!.n;
        obj.sql.exec("INSERT INTO events(seq, eid) VALUES (?, ?)", n, eid);
      }
      obj.commit({ method: "append", args: { eid }, key: eid });
      return obj.tip().seq;
    });
  }

  write(dep: Dep, name: string, replicated = false): void {
    if (dep.paused) return;
    const { obj, repl } = dep.objects.get(name)!;
    const eid = `e${this.seq++}`;
    const before = obj.view();
    const seq = this.append(obj, eid);
    if (seq === null) return;
    this.ackedOn.set(eid, name);
    if (before.role !== "primary" || obj.seen() !== before.epoch) this.violations.push(`StaleWriterBound: ${dep.cp} acked ${eid} as ${before.role} at ${before.epoch} having seen ${obj.seen()}`);
    if (!replicated) {
      this.acked.set(eid, "local");
      return;
    }
    repl.kick();
    const sync = this.members.find((m) => m.sync)!.cp;
    if (sync === dep.cp) return void this.acked.set(eid, "replicated");
    this.waiting.push({ dep, name, eid, seq, epoch: before.epoch, sync });
  }

  waiting: { dep: Dep; name: string; eid: string; seq: number; epoch: number; sync: CpId }[] = [];

  /** Replicated writes ack once the sync replica holds them, while their writer is still that epoch's primary. */
  private settleWaiting(): void {
    this.waiting = this.waiting.filter((w) => {
      const { obj } = w.dep.objects.get(w.name)!;
      const r = obj.role();
      if (r?.role !== "primary" || r.epoch !== w.epoch) return false;
      if ((obj.peer(w.sync).acked?.seq ?? 0) < w.seq) return true;
      this.acked.set(w.eid, "replicated");
      return false;
    });
  }

  async flush(): Promise<void> {
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
  }

  /** Delivers (or drops) one message; returns false when none can move. */
  async deliver(drop: boolean): Promise<boolean> {
    const ready = this.msgs.filter((m) => (m.phase === "request" ? !this.dep(m.to).paused : !this.dep(m.from).paused));
    if (!ready.length) return false;
    const m = ready[this.rand(ready.length)]!;
    if (m.phase === "request") {
      if (drop && this.rand(2) === 0) {
        this.msgs.splice(this.msgs.indexOf(m), 1);
        m.resolve({ status: 0, body: "dropped" });
      } else {
        m.reply = this.serve(m);
        m.phase = "reply";
        if (drop) m.reply = { status: 0, body: "reply lost" };
      }
    } else {
      this.msgs.splice(this.msgs.indexOf(m), 1);
      m.resolve(m.reply!);
    }
    await this.flush();
    return true;
  }

  tick(dep: Dep): void {
    if (dep.paused) return;
    dep.dueAt = Infinity;
    for (const { repl } of dep.objects.values()) void repl.tick();
  }

  leaders(name: string): Dep[] {
    return this.deps.filter((d) => ["primary", "draining"].includes(d.objects.get(name)!.obj.view().role));
  }

  primaryOf(name: string): Dep | null {
    const ps = this.leaders(name).sort((x, y) => (y.objects.get(name)!.obj.view().epoch - x.objects.get(name)!.obj.view().epoch));
    return ps[0] ?? null;
  }

  handoff(name: string): void {
    const p = this.primaryOf(name);
    if (!p || p.paused) return;
    const others = this.deps.filter((d) => d !== p && d.objects.get(name)!.obj.role()?.role === "replica");
    const t = others[this.rand(Math.max(others.length, 1))];
    if (!t) return;
    void p.objects.get(name)!.repl.rpc("handoff", { body: { target: t.cp, go: true } });
    this.stats.handoffs++;
  }

  force(cp: string, name: string): boolean {
    const d = this.dep(cp);
    const { obj, repl } = d.objects.get(name)!;
    if (d.paused || obj.role()?.role !== "replica") return false;
    void repl.rpc("force", { body: {} });
    return true;
  }

  /** M0-4's invariants that hold at every step. */
  check(): void {
    for (const name of this.names) {
      for (const d of this.deps) {
        const { obj } = d.objects.get(name)!;
        const r = obj.role();
        if (r && (r.role === "primary" || r.role === "draining")) {
          const k = `${name}@${r.epoch}`;
          const holder = this.epochHolder.get(k);
          if (holder && holder !== d.cp) this.violations.push(`EpochUnique: ${name} epoch ${r.epoch} held by ${holder} and ${d.cp}`);
          if (!holder) {
            const body = obj.sql.exec<{ body: string }>("SELECT body FROM epochs WHERE epoch = ?", r.epoch).toArray()[0];
            const previous = body ? (JSON.parse(body.body) as { previous: number | null }).previous : null;
            const pk = `${name}<${previous}`;
            if (this.successors.has(pk)) this.doubleForced = true;
            this.successors.add(pk);
          }
          this.epochHolder.set(k, d.cp);
          if (r.epoch < obj.seen()) this.violations.push(`Fencing: ${d.cp} leads ${name} at ${r.epoch} after seeing ${obj.seen()}`);
        }
        const log = obj.sql.exec<{ seq: number; epoch: number; sha: string }>("SELECT seq, epoch, sha FROM repl_log ORDER BY seq").toArray();
        for (let i = 1; i < log.length; i++) if (log[i]!.epoch < log[i - 1]!.epoch) this.violations.push(`EpochMonotone: ${d.cp} ${name} seq ${log[i]!.seq}`);
        const eids = obj.sql.exec<{ eid: string; n: number }>("SELECT eid, count(*) AS n FROM events GROUP BY eid HAVING n > 1").toArray();
        for (const e of eids) this.violations.push(`EidUnique: ${d.cp} ${name} holds ${e.eid} ${e.n} times`);
      }
      for (let i = 0; i < this.deps.length; i++)
        for (let j = i + 1; j < this.deps.length; j++) {
          const a = this.deps[i]!.objects.get(name)!.obj;
          const b = this.deps[j]!.objects.get(name)!.obj;
          const bs = new Map(b.sql.exec<{ seq: number; epoch: number; sha: string }>("SELECT seq, epoch, sha FROM repl_log").toArray().map((e) => [`${e.seq}/${e.epoch}`, e.sha]));
          for (const e of a.sql.exec<{ seq: number; epoch: number; sha: string }>("SELECT seq, epoch, sha FROM repl_log").toArray()) {
            const other = bs.get(`${e.seq}/${e.epoch}`);
            if (other && other !== e.sha) this.violations.push(`LogMatching: ${name} seq ${e.seq} epoch ${e.epoch} differs between ${this.deps[i]!.cp} and ${this.deps[j]!.cp}`);
          }
        }
      const p = this.primaryOf(name);
      if (p && !this.doubleForced) {
        const has = new Set(p.objects.get(name)!.obj.sql.exec<{ eid: string }>("SELECT eid FROM events").toArray().map((r) => r.eid));
        for (const [eid, how] of this.acked) if (how === "replicated" && this.ackedOn.get(eid) === name && !has.has(eid) && !this.inQuarantine(eid) && this.durableSince.has(eid)) this.violations.push(`DurableAck: ${eid} missing from primary ${p.cp}`);
      }
    }
  }

  /** Replicated acks taken before the newest promotion; those must be in the current primary. */
  durableSince = new Set<string>();

  inQuarantine(eid: string): boolean {
    return this.deps.some((d) => [...d.objects.values()].some(({ obj }) => obj.sql.exec("SELECT 1 FROM repl_quarantine WHERE entry LIKE ?", `%"${eid}"%`).toArray().length > 0));
  }

  /** Liveness: heal, stop promotions, run until every log equals the primary's and every acked write is in it once. */
  async converge(): Promise<void> {
    for (const d of this.deps) d.paused = false;
    for (let round = 0; round < 400; round++) {
      this.clock += STEP_MS * 4;
      for (const d of this.deps) this.tick(d);
      await this.flush();
      while (await this.deliver(false));
      this.settleWaiting();
      if (round > 10 && this.converged()) return;
    }
    for (const name of this.names) {
      const tips = this.deps.map((d) => `${d.cp}:${JSON.stringify(d.objects.get(name)!.obj.view())}`);
      this.violations.push(`Convergence: ${name} did not converge: ${tips.join(" ")} parked=${this.deps.map((d) => d.objects.get(name)!.obj.parked().length)}`);
    }
  }

  private converged(): boolean {
    return this.names.every((name) => {
      const p = this.primaryOf(name);
      if (!p || this.leaders(name).length !== 1) return false;
      const tip = p.objects.get(name)!.obj.tip();
      return this.deps.every((d) => {
        const o = d.objects.get(name)!.obj;
        return o.tip().sha === tip.sha && (o.parked().length === 0 || !this.route(d.cp, p.cp));
      });
    });
  }

  finalChecks(): void {
    for (const name of this.names) {
      const p = this.primaryOf(name);
      if (!p) continue;
      const counts = new Map(p.objects.get(name)!.obj.sql.exec<{ eid: string; n: number }>("SELECT eid, count(*) AS n FROM events GROUP BY eid").toArray().map((r) => [r.eid, r.n]));
      for (const [eid] of this.acked) if (this.ackedOn.get(eid) === name && counts.get(eid) !== 1 && !(counts.get(eid) === undefined && this.parkedWithoutRoute(name, eid, p.cp))) this.violations.push(`NoSilentLoss: ${eid} is in the primary ${counts.get(eid) ?? 0} times`);
      const digest = JSON.stringify(p.objects.get(name)!.obj.digest().tables);
      for (const d of this.deps) if (JSON.stringify(d.objects.get(name)!.obj.digest().tables) !== digest) this.violations.push(`Convergence: ${name} digests differ on ${d.cp}`);
    }
  }

  ackedOn = new Map<string, string>();

  route(from: string, to: string): boolean {
    return this.links.some((l) => l.from === from && l.to === to);
  }

  /** Re-sending needs a route from the deposed deployment to the primary; without one, the command stays listed. */
  private parkedWithoutRoute(name: string, eid: string, primary: string): boolean {
    return this.deps.some((d) => !this.route(d.cp, primary) && d.objects.get(name)!.obj.parked().some((p) => p.cmd.key === eid));
  }

  async run(): Promise<SimResult> {
    const rand = this.rand;
    let doubleDone = false;
    for (let step = 0; step < this.o.steps; step++) {
      this.clock += STEP_MS;
      const name = this.names[rand(this.names.length)]!;
      const k = rand(100);
      if (k < 30) {
        const d = this.deps[rand(3)]!;
        this.write(d, name, rand(4) === 0);
      } else if (k < 70) await this.deliver(rand(this.dropRate) === 0);
      else if (k < 80) this.tick(this.deps[rand(3)]!);
      else if (k < 85) {
        const d = this.deps[rand(3)]!;
        d.paused = !d.paused && this.deps.filter((x) => x.paused).length < 1;
      } else if (k < 89) {
        this.markDurable();
        this.handoff(name);
      } else if (k < 91) {
        const a = this.primaryOf(name);
        if (a) a.paused = true;
        this.markDurable();
        if (this.force("b", name)) this.stats.forces++;
      } else if (k < 92 && !doubleDone) {
        const a = this.primaryOf(name);
        if (a) a.paused = true;
        const fb = this.force("b", name);
        const fc = this.force("c", name);
        if (fb || fc) this.doubleForced = true;
        if (fb && fc) {
          this.stats.doubleForces++;
          doubleDone = true;
        }
      } else {
        for (const d of this.deps) if (d.dueAt <= this.clock) this.tick(d);
      }
      await this.flush();
      this.settleWaiting();
      this.check();
      if (this.violations.length) break;
    }
    if (!this.violations.length) {
      await this.converge();
      this.check();
      this.finalChecks();
    }
    return { violations: this.violations, handoffs: this.stats.handoffs, forces: this.stats.forces, doubleForces: this.stats.doubleForces, acked: this.acked.size };
  }

  /**
   * The user-wide hand-off of §1.2 over `objects` objects (obj:0 plays UserDO and assumes last):
   * fence every object, drain, assume. Cross-object calls retry the same key until one deployment
   * takes them. After every step no object may be writable on two deployments.
   */
  async runFence(): Promise<SimResult> {
    const rand = this.rand;
    const pending: { name: string; key: string }[] = [];
    let phase: "before" | "fence" | "drain" | "assume" | "done" = "before";
    const target = this.deps[1 + rand(2)]!;
    const source = this.dep("a");
    const callOnce = (name: string, key: string): boolean => {
      for (const d of this.deps) {
        const { obj } = d.objects.get(name)!;
        if (!d.paused && !obj.wouldRefuse() && obj.view().role === "primary") {
          this.append(obj, key);
          this.ackedOn.set(key, name);
          this.acked.set(key, "local");
          return true;
        }
      }
      return false;
    };
    for (let step = 0; step < this.o.steps || phase !== "done"; step++) {
      if (step > this.o.steps * 40) {
        const views = this.names.map((n) => `${n}[${this.deps.map((d) => { const o = d.objects.get(n)!.obj; const v = o.view(); return `${d.cp}:${v.role}@${v.epoch}/${v.tip.seq}${o.consistent() ? "" : "!c"}`; }).join(" ")}]`);
        this.violations.push(`Convergence: hand-off stuck in ${phase} to ${target.cp}: ${views.join(" ")} links=${this.links.length}`);
        break;
      }
      this.clock += STEP_MS;
      const k = rand(100);
      if (phase === "before" && step > this.o.steps / 4) {
        phase = "fence";
        for (const name of this.names) await source.objects.get(name)!.repl.rpc("handoff", { body: { target: target.cp, go: false } });
        this.stats.handoffs++;
      } else if (phase === "fence" && this.names.every((n) => source.objects.get(n)!.obj.role()?.role === "draining")) phase = "drain";
      else if (phase === "drain" && this.names.every((n) => { const o = source.objects.get(n)!.obj; return o.peer(target.cp).acked?.sha === o.tip().sha; })) phase = "assume";
      else if (phase === "assume") {
        const left = this.names.filter((n) => source.objects.get(n)!.obj.role()?.role === "draining");
        if (!left.length) phase = "done";
        else {
          const next = left.length === 1 ? left[0]! : left.filter((n) => n !== "obj:0")[rand(left.length - 1)]!;
          await source.objects.get(next)!.repl.rpc("assume_now", { body: {} });
        }
      }
      if (k < 25) pending.push({ name: this.names[rand(this.names.length)]!, key: `x${this.seq++}` });
      else if (k < 65) for (let i = 0; i < 4; i++) await this.deliver(rand(this.dropRate) === 0);
      else for (const d of this.deps) if (d.dueAt <= this.clock || rand(4) === 0) this.tick(d);
      for (let i = pending.length - 1; i >= 0; i--) if (callOnce(pending[i]!.name, pending[i]!.key)) pending.splice(i, 1);
      await this.flush();
      for (const name of this.names) {
        const writable = this.deps.filter((d) => d.objects.get(name)!.obj.wouldRefuse() === null && d.objects.get(name)!.obj.view().role === "primary");
        if (writable.length > 1) this.violations.push(`Fence: ${name} writable on ${writable.map((d) => d.cp).join(" and ")}`);
      }
      this.check();
      if (this.violations.length) break;
    }
    if (!this.violations.length) {
      await this.converge();
      for (const { name, key } of pending.splice(0)) if (!callOnce(name, key)) this.violations.push(`Fence: call ${key} never landed`);
      await this.converge();
      this.finalChecks();
    }
    return { violations: this.violations, handoffs: this.stats.handoffs, forces: 0, doubleForces: 0, acked: this.acked.size };
  }

  /** From the next promotion on, every replicated ack so far must be in the primary. */
  private markDurable(): void {
    for (const [eid, how] of this.acked) if (how === "replicated") this.durableSince.add(eid);
  }
}

function stateSetName(obj: ReplObject, name: string): void {
  obj.sql.exec("INSERT INTO repl_state(key, value) VALUES ('name', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", name);
}

/** The synchronous inbound ops, as the route hands them to an object. */
function syncRpc(r: Replicator, op: string, body: unknown): unknown {
  const o = r.obj;
  const b = body as Record<string, unknown>;
  switch (op) {
    case "ship":
      return o.ship(b as never);
    case "pull":
      return o.pull(b as never);
    case "snapshot":
      return o.snapshot(b as never);
    case "import":
      return o.importPage(b as never, b.from as CpId, b.first === true, (b.until as never) ?? null, String(b.stream ?? ""));
    case "role":
      return o.view();
    case "assume": {
      const reply = o.assume(b.from as CpId, b.tip as never);
      if (reply.ok) r.kick();
      return reply;
    }
    case "release":
      return o.release(b.from as CpId, b.tip as never);
    default:
      return { error: "unknown_op", op };
  }
}
