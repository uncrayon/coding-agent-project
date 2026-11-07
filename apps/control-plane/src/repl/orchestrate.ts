// User-wide replication (docs/M4-PLAN.md §1.2, §1.5), driven by UserDO on each deployment: the
// deployment set (`deployments`, `cp_links`), the attach sweep that tells every registered object
// its name and the set, replicate, the fenced hand-off, force-all, status and wipe. Each alarm makes
// at most `CALLS_PER_STEP` calls to other objects, under Cloudflare's 50 subrequests (P0 row 14).
import type {
  CpEndpoint,
  CpId,
  CpLink,
  CpMember,
  DeploymentStatus,
  Epoch,
  HandoffCancel,
  HandoffOutcome,
  HandoffPhase,
  HandoffRecord,
  HandoffWaiting,
  HelloReply,
  ObjectName,
  ObjectReplState,
  ReplClass,
  ReplicationStatus,
  SetId,
  Tip,
} from "@alethio/protocol";
import type { Env } from "../env.ts";
import { ulid } from "../util.ts";
import { stateSet } from "./capture.ts";
import { confVersion, type Conf } from "./object.ts";
import type { Net } from "./outbound.ts";
import { REPL_CLASSES, stubOf } from "./routes.ts";
import type { Replicator } from "./transport.ts";

export const CALLS_PER_STEP = 40;
const IN_FLIGHT = 8;
const HANDOFF_TIMEOUT_MS = 30_000;

/** UserDO's own tables for the set (captured) and its bookkeeping (local, `LOCAL_TABLES`). */
export const USER_TABLES = [
  "CREATE TABLE IF NOT EXISTS deployments(cp TEXT PRIMARY KEY, idx INTEGER NOT NULL UNIQUE, url TEXT NOT NULL, sync INTEGER NOT NULL DEFAULT 0)",
  "CREATE UNIQUE INDEX IF NOT EXISTS deployments_one_sync ON deployments(sync) WHERE sync = 1",
  "CREATE TABLE IF NOT EXISTS cp_links(src TEXT, dst TEXT, url TEXT NOT NULL, checked_at TEXT NOT NULL, PRIMARY KEY (src, dst))",
  "CREATE TABLE IF NOT EXISTS repl_progress(name TEXT PRIMARY KEY, class TEXT NOT NULL, state TEXT NOT NULL, head TEXT, at INTEGER NOT NULL, conf TEXT)",
  "CREATE TABLE IF NOT EXISTS repl_attached(name TEXT PRIMARY KEY, version TEXT NOT NULL)",
];

type Fail = { status: number; error: Record<string, unknown> };
const fail = (status: number, error: string, extra: Record<string, unknown> = {}): Fail => ({ status, error: { error, ...extra } });

/** What the current stage's last call to an object it has not passed answered, or the error it threw. */
type Reply = { name: ObjectName; last: string };
/**
 * One user-wide operation in progress on this deployment. Each step works on at most a step's worth
 * of objects, so `done` names the objects through the current stage (a hand-off's phase, its cancel
 * once `cancelling`, or the force), and a stage ends when it holds every object; `last` holds the
 * replies of the rest, the longest ago first. A hand-off keeps every phase it entered; `moved` is when it last made
 * progress, which its timeout counts from; `cancel` is why its cancel began.
 */
type Handoff = {
  op: "handoff";
  to: CpId;
  phase: HandoffPhase;
  phases: HandoffPhase[];
  started: number;
  moved: number;
  assumed: boolean;
  cancelling: boolean;
  done: ObjectName[];
  last: Reply[];
  cancel: HandoffCancel | null;
};
type Force = { op: "force"; started: number; done: ObjectName[]; last: Reply[] };
type Op = Handoff | Force | null;
type Obj = { name: ObjectName; cls: ReplClass };
/** One step's pass over a stage: who got through, what the others answered, and the first error a call threw. */
type Pass = { passed: ObjectName[]; replies: Reply[]; error: { thrown: unknown } | null };

const USER = "user:default" as ObjectName;

/** An object's position against `to`, as a drain reads it. */
function lag(s: ObjectReplState, to: CpId): string {
  const p = s.peers.find((x) => x.cp === to);
  return `tip ${s.tip.seq}, ${to} acked ${p?.acked?.seq ?? "nothing"}${p?.last_error ? `, last error ${p.last_error}` : ""}`;
}

interface Progress {
  name: ObjectName;
  class: ReplClass;
  state: ObjectReplState;
  /** The primary's tip as this deployment last saw it (a replica's lag), or null on the primary. */
  head: Tip | null;
  /** The version of the conf the object was attached with when it reported (`confVersion`). */
  conf: string | null;
}

export class Orchestrator {
  readonly user: Replicator;
  readonly env: Env;
  readonly net: Net;
  readonly forceAfterMs: number;

  constructor(user: Replicator, env: Env, net: Net, forceAfterMs: number) {
    this.user = user;
    this.env = env;
    this.net = net;
    this.forceAfterMs = forceAfterMs;
  }

  private get o() {
    return this.user.obj;
  }
  private get sql() {
    return this.o.sql;
  }
  private get self() {
    return this.o.self!;
  }

  // ---------- the set ----------

  members(): CpMember[] {
    return this.sql
      .exec<{ cp: string; idx: number; url: string; sync: number }>("SELECT cp, idx, url, sync FROM deployments ORDER BY idx")
      .toArray()
      .map((r) => ({ cp: r.cp as CpId, index: r.idx as CpMember["index"], url: r.url, sync: r.sync === 1 }));
  }

  links(): CpLink[] {
    return this.sql
      .exec<{ src: string; dst: string; url: string; checked_at: string }>("SELECT src, dst, url, checked_at FROM cp_links ORDER BY src, dst")
      .toArray()
      .map((r) => ({ from: r.src as CpId, to: r.dst as CpId, url: r.url, checked_at: r.checked_at }));
  }

  primary(): CpId {
    const r = this.o.role();
    return r?.role === "replica" || r?.role === "deposed" ? r.primary : this.self.cp;
  }

  /** This deployment's replication set: UserDO's own, from the `replicate` that minted it or the `join` that named it. */
  set(): SetId | null {
    return this.o.set();
  }

  /** The conf every object of this user is attached with on this deployment. */
  conf(name: ObjectName, set: SetId | null = this.set()): Conf {
    return { name, set: set!, primary: this.primary(), userEpoch: this.o.view().epoch, members: this.members(), links: this.links() };
  }

  private version(): string {
    return confVersion(this.conf("user:default" as ObjectName));
  }

  /** Every object of the user: UserDO, the registry, and what `objects` registers (NodeDO is not replicated). */
  objects(): { name: ObjectName; cls: ReplClass }[] {
    const rows = this.sql.exec<{ name: string; class: string }>("SELECT name, class FROM objects ORDER BY name").toArray();
    const out = [{ name: "user:default" as ObjectName, cls: "UserDO" as ReplClass }, { name: "registry:default" as ObjectName, cls: "RegistryDO" as ReplClass }];
    for (const r of rows) if ((REPL_CLASSES as string[]).includes(r.class) && r.class !== "UserDO" && r.name !== "registry:default") out.push({ name: r.name as ObjectName, cls: r.class as ReplClass });
    return out;
  }

  private call(cls: ReplClass, name: ObjectName, op: string, body: unknown = {}): Promise<unknown> {
    return stubOf(this.env, cls, name).replRpc(op, { name, body });
  }

  /**
   * Calls `f` on the objects of `items` that `op`'s stage has not passed, `IN_FLIGHT` at a time, as
   * many as `budget` allows at `cost` calls each: first those it has not asked, then those it asked
   * longest ago, so each is asked again within a few steps however many cannot pass. `f` answers null
   * for an object that passed, and otherwise what it answered instead.
   */
  private async pass(items: Obj[], op: NonNullable<Op>, budget: number, cost: number, f: (x: Obj) => Promise<string | null>): Promise<Pass> {
    const skip = new Set(op.done);
    const asked = new Map(op.last.map((x, i) => [x.name, i]));
    const todo = items
      .filter((x) => !skip.has(x.name))
      .sort((a, b) => (asked.get(a.name) ?? -1) - (asked.get(b.name) ?? -1))
      .slice(0, Math.max(0, Math.floor(budget / cost)));
    const out: Pass = { passed: [], replies: [], error: null };
    await this.each(todo, todo.length, async (x) => {
      try {
        const why = await f(x);
        if (why === null) out.passed.push(x.name);
        else out.replies.push({ name: x.name, last: why });
      } catch (e) {
        out.replies.push({ name: x.name, last: `error: ${String(e)}` });
        out.error ??= { thrown: e };
      }
    });
    return out;
  }

  /**
   * Records a pass on the operation `op`, if it is still the one in progress; true once every one of
   * `rest` is through. A call that threw still fails the step, once its reply is recorded.
   */
  private through(op: NonNullable<Op>, rest: Obj[], r: Pass, own: { name: ObjectName; why: string | null } | null = null): boolean {
    const all = this.o.store.tx(() => {
      const cur = this.op();
      if (!cur || !this.still(op)) return false;
      const done = new Set([...cur.done, ...r.passed]);
      const mine = own?.why == null ? [] : [{ name: own.name, last: own.why }];
      const now = new Set([...r.passed, ...r.replies.map((x) => x.name), ...(own ? [own.name] : [])]);
      const last = [...cur.last.filter((x) => !now.has(x.name)), ...r.replies, ...mine];
      if (cur.op === "force") this.setOp({ ...cur, done: [...done], last });
      else this.setOp({ ...cur, done: [...done], last, moved: done.size > cur.done.length ? this.o.now() : cur.moved });
      return rest.every((x) => done.has(x.name)) && own?.why == null;
    });
    if (r.error) throw r.error.thrown;
    return all;
  }

  /** The objects the operation's current stage has not passed, each with its last reply. */
  private waiting(op: NonNullable<Op>): HandoffWaiting[] {
    const done = new Set(op.done);
    const last = new Map(op.last.map((x) => [x.name, x.last]));
    return this.objects()
      .filter((x) => (x.cls === "UserDO" ? last.has(x.name) : !done.has(x.name)))
      .map((x) => ({ name: x.name, last: last.get(x.name) ?? null }));
  }

  /** Runs `f` over `items`, `IN_FLIGHT` at a time, at most `budget` calls; returns how many it made. */
  private async each<T>(items: T[], budget: number, f: (t: T) => Promise<void>): Promise<number> {
    const todo = items.slice(0, budget);
    for (let i = 0; i < todo.length; i += IN_FLIGHT) await Promise.all(todo.slice(i, i + IN_FLIGHT).map(f));
    return todo.length;
  }

  // ---------- the attach sweep ----------

  /** Attaches objects whose conf changed; UserDO itself first, in place. Returns calls made. */
  async sweep(budget = CALLS_PER_STEP): Promise<number> {
    if (!this.members().length) return 0;
    const v = this.version();
    const attached = new Map(this.sql.exec<{ name: string; version: string }>("SELECT name, version FROM repl_attached").toArray().map((r) => [r.name, r.version]));
    if (attached.get("user:default") !== v) {
      this.o.store.tx(() => {
        this.o.attach(this.conf("user:default" as ObjectName));
        this.sql.exec("INSERT INTO repl_attached(name, version) VALUES ('user:default', ?) ON CONFLICT(name) DO UPDATE SET version = excluded.version", v);
      });
    }
    const stale = this.objects().filter((x) => x.cls !== "UserDO" && attached.get(x.name) !== v);
    return this.each(stale, budget, async (x) => {
      await this.call(x.cls, x.name, "attach", this.conf(x.name));
      this.sql.exec("INSERT INTO repl_attached(name, version) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET version = excluded.version", x.name, v);
    });
  }

  // ---------- replicate ----------

  private async hello(url: string, probe: { cp: CpId; url: string }[]): Promise<HelloReply | null> {
    const r = await this.net.send(url, "/repl/_/hello", { probe });
    return r.status === 200 ? (r.body as HelloReply) : null;
  }

  /**
   * Registers the deployment at `url`: measures links both ways with hello, refuses a taken index,
   * an id that comes back with another index, or a pair with no route, then joins it and starts
   * shipping (the sweep attaches every object; a fresh replica bootstraps from snapshots).
   */
  async replicate(req: { url: string; sync: boolean | null }): Promise<Fail | { deployment: CpMember; links: CpLink[]; objects: number }> {
    if (this.o.view().role !== "primary") return fail(409, "read_only", { primary: this.o.endpoint(this.primary()) });
    const members = this.members().length ? this.members() : [{ cp: this.self.cp, index: this.self.index as CpMember["index"], url: this.self.url, sync: false }];
    const others = members.filter((m) => m.cp !== this.self.cp);
    const hello = await this.hello(req.url, members.map((m) => ({ cp: m.cp, url: m.url })));
    if (!hello) {
      return fail(409, "no_route");
    }
    const taken = members.find((m) => m.index === hello.index && m.cp !== hello.cp);
    if (taken) return fail(409, "index_taken");
    const same = members.find((m) => m.cp === hello.cp);
    if (same && same.index !== hello.index) return fail(409, "identity_mismatch");
    if (hello.cp === this.self.cp) return fail(409, "identity_mismatch");
    if (hello.set !== null && hello.set !== this.set()) return fail(409, "in_another_set", { set: hello.set });
    const now = new Date(this.o.now()).toISOString();
    const links: CpLink[] = [{ from: this.self.cp, to: hello.cp, url: req.url, checked_at: now }];
    for (const r of hello.reached) links.push({ from: hello.cp, to: r.cp, url: r.url, checked_at: now });
    for (const m of others) {
      const back = await this.hello(m.url, [{ cp: hello.cp, url: hello.url }]);
      if (back?.reached.some((r) => r.cp === hello.cp)) links.push({ from: m.cp, to: hello.cp, url: hello.url, checked_at: now });
    }
    if (!links.some((l) => l.from === hello.cp && l.to === this.self.cp) && !links.some((l) => l.from === this.self.cp && l.to === hello.cp)) return fail(409, "no_route");
    const sync = req.sync ?? !others.some((m) => m.sync);
    const member: CpMember = { cp: hello.cp, index: hello.index, url: hello.url, sync };
    this.o.store.tx(() => {
      if (!this.members().length) this.sql.exec("INSERT INTO deployments(cp, idx, url, sync) VALUES (?, ?, ?, 0)", this.self.cp, this.self.index, this.self.url);
      if (sync) this.sql.exec("UPDATE deployments SET sync = 0 WHERE sync = 1");
      this.sql.exec(
        "INSERT INTO deployments(cp, idx, url, sync) VALUES (?, ?, ?, ?) ON CONFLICT(cp) DO UPDATE SET url = excluded.url, sync = excluded.sync",
        member.cp,
        member.index,
        member.url,
        sync ? 1 : 0,
      );
      for (const l of links)
        this.sql.exec(
          "INSERT INTO cp_links(src, dst, url, checked_at) VALUES (?, ?, ?, ?) ON CONFLICT(src, dst) DO UPDATE SET url = excluded.url, checked_at = excluded.checked_at",
          l.from,
          l.to,
          l.url,
          l.checked_at,
        );
      this.o.commit(null);
      // The first replicate from a deployment in no set creates the set.
      if (this.set() === null) this.o.attach(this.conf("user:default" as ObjectName, `set_${ulid()}` as SetId));
    });
    const joined = await this.net.send(req.url, "/repl/UserDO/user%3Adefault/join", this.conf("user:default" as ObjectName));
    if (joined.status === 409) return fail(409, "in_another_set", { set: (joined.body as { set: SetId }).set });
    if (joined.status !== 200) return fail(503, "no_route", { detail: `join: ${joined.status}` });
    await this.sweep();
    this.user.kick();
    return { deployment: member, links: this.links(), objects: this.objects().length };
  }

  /** `join` on the new member: UserDO takes the set's conf (yielding any state it had by default), unless it is in another set. */
  join(conf: Conf): Fail | { ok: boolean } {
    const mine = this.set();
    if (mine !== null && mine !== conf.set) return fail(409, "in_another_set", { set: mine });
    this.o.store.tx(() => this.o.attach(conf));
    return { ok: true };
  }

  setSync(cp: CpId): Fail | { ok: true } {
    if (!this.members().some((m) => m.cp === cp && m.cp !== this.primary())) return fail(404, "not_found");
    this.o.store.tx(() => {
      this.sql.exec("UPDATE deployments SET sync = 0 WHERE sync = 1");
      this.sql.exec("UPDATE deployments SET sync = 1 WHERE cp = ?", cp);
      this.o.commit(null);
    });
    return { ok: true };
  }

  // ---------- progress and status ----------

  progress(p: Progress): { ok: true } {
    this.sql.exec(
      "INSERT INTO repl_progress(name, class, state, head, at, conf) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET state = excluded.state, head = excluded.head, at = excluded.at, conf = excluded.conf",
      p.name,
      p.class,
      JSON.stringify(p.state),
      p.head ? JSON.stringify(p.head) : null,
      this.o.now(),
      p.conf ?? null,
    );
    return { ok: true };
  }

  private progressRows(): Progress[] {
    const rows = this.sql.exec<{ name: string; class: string; state: string; head: string | null; conf: string | null }>("SELECT name, class, state, head, conf FROM repl_progress ORDER BY name").toArray();
    return rows.map((r) => ({ name: r.name as ObjectName, class: r.class as ReplClass, state: JSON.parse(r.state) as ObjectReplState, head: r.head ? (JSON.parse(r.head) as Tip) : null, conf: r.conf }));
  }

  /** Every registered object, with its last reported state (fresh until it reports). */
  objectStates(): ObjectReplState[] {
    const rows = new Map(this.progressRows().map((p) => [p.name, p.state]));
    return this.objects().map((x) =>
      x.cls === "UserDO" ? this.user.state() : (rows.get(x.name) ?? { name: x.name, class: x.cls, role: "fresh", epoch: 0 as Epoch, tip: { seq: 0, epoch: 0 as Epoch, sha: "0".repeat(64) }, peers: [] }),
    );
  }

  /** Entries this deployment lacks against the primary, over every object it has heard about. */
  private lag(): { entries: number; objects: number } {
    let entries = 0;
    let objects = 0;
    for (const p of this.progressRows()) {
      if (!p.head) continue;
      const d = Math.max(0, p.head.seq - p.state.tip.seq);
      entries += d;
      if (d) objects++;
    }
    const own = this.user.head();
    if (own) {
      const d = Math.max(0, own.seq - this.o.tip().seq);
      entries += d;
      if (d) objects++;
    }
    return { entries, objects };
  }

  status(): ReplicationStatus {
    const members = this.members();
    const v = this.o.view();
    const selfMember = members.find((m) => m.cp === this.self.cp);
    const op = this.op();
    const rows = this.progressRows();
    const leads = v.role === "primary" || v.role === "draining";
    const version = this.version();
    const own = this.o.conf();
    const reports = new Map(rows.map((r) => [r.name as string, r]));
    const states = this.objects().map((x) => (x.cls === "UserDO" ? { state: this.user.state(), conf: own && confVersion(own) } : (reports.get(x.name) ?? null)));
    const deployments: DeploymentStatus[] = members.map((m) => {
      if (m.cp === this.self.cp) {
        const lag = this.lag();
        return { cp: m, role: v.role, lag_entries: v.role === "primary" ? 0 : lag.entries, lagging_objects: v.role === "primary" ? 0 : lag.objects, last_contact_at: null, last_error: null };
      }
      let lag = 0;
      let lagging = 0;
      let last: number | null = null;
      let error = this.o.peer(m.cp).lastError;
      for (const s of states) {
        const peer = s?.state.peers.find((x) => x.cp === m.cp);
        if (!peer && !leads) continue;
        // The leader's acks are what a member holds. A report made under an earlier conf (the member
        // may have been wiped and replicated to since), or none yet, says nothing of it; a peer that
        // never acked holds nothing.
        const acked = s && (s.conf === version || !leads) ? (peer?.acked ?? null) : null;
        const behind = acked ? Math.max(0, s!.state.tip.seq - acked.seq) : Math.max(leads ? 1 : 0, s?.state.tip.seq ?? 0);
        lag += behind;
        if (behind) lagging++;
        if (peer?.last_ok_at) last = Math.max(last ?? 0, Date.parse(peer.last_ok_at));
        error ??= peer?.last_error ? `${s!.state.name}: ${peer.last_error}` : null;
      }
      const role = m.cp === this.primary() ? "primary" : this.user.detached && v.role !== "primary" ? "detached" : v.role === "primary" || v.role === "draining" ? "replica" : "unknown";
      return { cp: m, role, lag_entries: lag, lagging_objects: lagging, last_contact_at: last ? new Date(last).toISOString() : null, last_error: error };
    });
    const primary = members.find((m) => m.cp === this.primary()) ?? null;
    const silent = this.o.now() - this.o.lastContact;
    const lag = this.lag();
    const sync = members.find((m) => m.sync);
    const roles = new Set(rows.map((r) => r.state.role));
    roles.add(v.role);
    const selfRole: ReplicationStatus["self"]["role"] =
      op?.op === "handoff" ? "mixed" : v.role === "fresh" ? "replica" : (v.role as ReplicationStatus["self"]["role"]);
    return {
      self: { cp: this.self.cp, index: this.self.index as CpEndpoint["index"], url: this.self.url, role: selfMember || v.role !== "primary" ? selfRole : "primary" },
      primary: primary ? { cp: primary.cp, index: primary.index, url: primary.url } : null,
      epoch: v.epoch,
      deployments,
      links: this.links(),
      objects: this.objects().length,
      handoff:
        op?.op === "handoff"
          ? { to: op.to, phase: op.phase, started_at: new Date(op.started).toISOString(), remaining: Math.max(0, this.objects().length - 1 - op.done.length), cancelling: op.cancelling, waiting: this.waiting(op) }
          : null,
      last_handoff: this.lastHandoff(),
      force: {
        allowed: v.role === "replica" && sync?.cp === this.self.cp && silent >= this.forceAfterMs,
        silent_ms: v.role === "primary" ? 0 : silent,
        lag_entries: lag.entries,
        not_resendable: this.o.notResendable().length,
      },
      claims_paused: sync && v.role === "primary" && this.o.peer(sync.cp).lastError ? sync.cp : null,
      reissue: this.reissue(),
    };
  }

  /** After a hand-off the old primary held every entry when it drained: it becomes the sync replica. */
  afterHandoff(previous: CpId): void {
    if (!this.members().some((m) => m.cp === previous)) return;
    this.sql.exec("UPDATE deployments SET sync = 0 WHERE sync = 1");
    this.sql.exec("UPDATE deployments SET sync = 1 WHERE cp = ?", previous);
  }

  // ---------- hand-off and force ----------

  op(): Op {
    const raw = this.sql.exec<{ value: string }>("SELECT value FROM local_meta WHERE key = 'repl.op'").toArray()[0]?.value;
    if (!raw) return null;
    const op = JSON.parse(raw) as (Omit<Handoff, "moved" | "cancelling" | "done" | "last" | "cancel"> & Partial<Handoff>) | (Omit<Force, "done" | "last"> & Partial<Force>);
    // An operation stored before stages tracked their objects starts its stage over.
    return op.op === "handoff"
      ? { ...op, moved: op.moved ?? op.started, cancelling: op.cancelling ?? false, done: op.done ?? [], last: op.last ?? [], cancel: op.cancel ?? null }
      : { ...op, done: op.done ?? [], last: op.last ?? [] };
  }

  /** The operation `op` read at the start of a step is still the one in progress, at the same stage (a cancel may have begun or ended it meanwhile). */
  private still(op: NonNullable<Op>): boolean {
    const now = this.op();
    if (now === null || now.op !== op.op || now.started !== op.started) return false;
    return now.op !== "handoff" || op.op !== "handoff" || (now.phase === op.phase && now.cancelling === op.cancelling);
  }

  /** The hand-off in progress moves to `phase`, recorded in its history in the same write; from assume on it can only roll forward. */
  private enter(phase: HandoffPhase): void {
    const op = this.op();
    if (op?.op === "handoff") this.setOp({ ...op, phase, phases: [...op.phases, phase], done: [], last: [], moved: this.o.now(), assumed: op.assumed || phase === "assume" });
  }

  /** The hand-off in progress ends: its history, as stored now, becomes `last_handoff` in the write that clears it. */
  private endHandoff(outcome: HandoffOutcome): void {
    const op = this.op();
    if (op?.op !== "handoff") return;
    const record: HandoffRecord = { to: op.to, phases: op.phases, outcome, started_at: new Date(op.started).toISOString(), ended_at: new Date(this.o.now()).toISOString(), cancel: outcome === "cancelled" ? op.cancel : null };
    this.sql.exec("INSERT INTO local_meta(key, value) VALUES ('repl.last_handoff', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(record));
    this.setOp(null);
  }

  lastHandoff(): HandoffRecord | null {
    const raw = this.sql.exec<{ value: string }>("SELECT value FROM local_meta WHERE key = 'repl.last_handoff'").toArray()[0]?.value;
    return raw ? (JSON.parse(raw) as HandoffRecord) : null;
  }

  private setOp(op: Op): void {
    if (op === null) this.sql.exec("DELETE FROM local_meta WHERE key = 'repl.op'");
    else this.sql.exec("INSERT INTO local_meta(key, value) VALUES ('repl.op', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(op));
  }

  /** Planned hand-off from this primary to `to`: fence (UserDO first), drain, assume (UserDO last). */
  handoff(to: CpId): Fail | { ok: true } {
    if (this.o.view().role !== "primary") return fail(409, "read_only", { primary: this.o.endpoint(this.primary()) });
    if (!this.members().some((m) => m.cp === to && m.cp !== this.self.cp)) return fail(404, "not_found");
    if (this.op()) return fail(409, "busy");
    this.o.store.tx(() => {
      this.o.ensureCreated();
      this.o.transition({ on: "handoff", target: to, since: new Date(this.o.now()).toISOString() });
      stateSet(this.sql, "handoff_go", null);
      this.setOp({ op: "handoff", to, phase: "fence", phases: ["fence"], started: this.o.now(), moved: this.o.now(), assumed: false, cancelling: false, done: [], last: [], cancel: null });
    });
    return { ok: true };
  }

  /**
   * Before the first assume, every object goes back to primary at the same epoch, UserDO last. The
   * cancel is a stage of the hand-off that the steps run, so `ok` means it has begun; the hand-off's
   * `last_handoff` says `cancelled` once every object is back, and why the cancel began.
   */
  cancel(cause: HandoffCancel["cause"] = "requested"): Fail | { ok: true } {
    const op = this.op();
    if (op?.op !== "handoff") return fail(404, "not_found");
    if (op.assumed) return fail(409, "busy", { detail: "past the first assume: rolling forward" });
    if (!op.cancelling) {
      const why: HandoffCancel = { cause, phase: op.phase, stalled_ms: Math.max(0, this.o.now() - op.moved), waiting: this.waiting(op) };
      this.o.store.tx(() => this.still(op) && this.setOp({ ...op, cancelling: true, done: [], last: [], moved: this.o.now(), cancel: why }));
    }
    return { ok: true };
  }

  /** Force-promotes every object here: only on the sync replica, only once the primary went silent. */
  force(acknowledgeLag: number): Fail | { ok: true; epoch: Epoch } {
    const s = this.status();
    const sync = this.members().find((m) => m.sync);
    if (this.o.view().role !== "replica") return fail(409, "read_only", { primary: this.o.endpoint(this.primary()) });
    if (sync?.cp !== this.self.cp) return fail(409, "not_sync");
    if (!s.force.allowed) return fail(409, "primary_reachable");
    if (acknowledgeLag !== s.force.lag_entries) return fail(409, "lag_changed");
    const r = this.o.role();
    const epoch = this.o.store.tx(() => {
      const e = this.o.promote("force", r?.role === "replica" ? r.primary : null);
      if (e !== null) this.setOp({ op: "force", started: this.o.now(), done: [], last: [] });
      return e;
    });
    if (epoch === null) return fail(409, "read_only", { primary: null });
    this.user.kick();
    return { ok: true, epoch };
  }

  /** One alarm's worth of the operation in progress, plus the sweep. */
  async step(): Promise<boolean> {
    let budget = CALLS_PER_STEP;
    budget -= await this.sweep(Math.min(budget, 16));
    const op = this.op();
    if (!op) return false;
    const rest = this.objects().filter((x) => x.cls !== "UserDO");
    if (op.op === "force") {
      const r = await this.pass(rest, op, budget, 1, async (x) => {
        const reply = (await this.call(x.cls, x.name, "force")) as { ok: boolean; state?: ObjectReplState };
        return reply.state?.role === "primary" || reply.state?.role === "fresh" ? null : `force ok=${reply.ok}, role ${reply.state?.role ?? "unknown"}`;
      });
      if (this.through(op, rest, r)) this.o.store.tx(() => this.still(op) && this.setOp(null));
      return true;
    }
    if (op.cancelling) {
      const r = await this.pass(rest, op, budget, 1, async (x) => (await this.call(x.cls, x.name, "cancel"), null));
      if (this.through(op, rest, r)) {
        this.o.store.tx(() => {
          if (!this.still(op)) return;
          this.o.transition({ on: "cancel" });
          stateSet(this.sql, "handoff_go", null);
          this.endHandoff("cancelled");
        });
      }
      return true;
    }
    if (op.phase === "fence" || op.phase === "drain") {
      if (this.o.now() - op.moved > HANDOFF_TIMEOUT_MS) return this.cancel("timeout"), true;
    }
    if (op.phase === "fence") {
      const r = await this.pass(rest, op, budget, 1, async (x) => {
        const reply = (await this.call(x.cls, x.name, "handoff", { target: op.to, go: false })) as { ok: boolean; state?: ObjectReplState };
        return reply.ok ? null : `handoff refused, role ${reply.state?.role ?? "unknown"} at epoch ${reply.state?.epoch ?? "?"}`;
      });
      if (this.through(op, rest, r)) this.o.store.tx(() => this.still(op) && this.enter("drain"));
      return true;
    }
    if (op.phase === "drain") {
      const r = await this.pass(rest, op, budget - 1, 1, async (x) => {
        const s = (await this.call(x.cls, x.name, "tick")) as ObjectReplState;
        return s.peers.some((p) => p.cp === op.to && p.acked?.sha === s.tip.sha) ? null : lag(s, op.to);
      });
      await this.user.tick();
      const mine = this.user.state();
      const own = this.o.peer(op.to).acked?.sha === this.o.tip().sha ? null : lag(mine, op.to);
      if (this.through(op, rest, r, { name: USER, why: own })) this.o.store.tx(() => this.still(op) && this.enter("assume"));
      return true;
    }
    // assume_now, tick and state: three calls an object; UserDO's own tick is the step's last call.
    const r = await this.pass(rest, op, budget - 1, 3, async (x) => {
      const a = (await this.call(x.cls, x.name, "assume_now")) as { ok: boolean };
      if (a.ok) await this.call(x.cls, x.name, "tick");
      const s = (await this.call(x.cls, x.name, "state")) as ObjectReplState;
      return s.role === "replica" ? null : `assume_now ok=${a.ok}, role ${s.role}, ${lag(s, op.to)}`;
    });
    if (this.through(op, rest, r)) {
      this.o.store.tx(() => stateSet(this.sql, "handoff_go", "1"));
      await this.user.tick();
      const mine = this.user.state();
      if (mine.role === "replica") this.o.store.tx(() => this.endHandoff("assumed"));
      else this.through(op, rest, { passed: [], replies: [], error: null }, { name: USER, why: `role ${mine.role}, ${lag(mine, op.to)}` });
    }
    return true;
  }

  // ---------- wipe ----------

  /** Deletes up to `CALLS_PER_STEP` objects' storage; UserDO's own goes last. */
  async wipeStep(): Promise<{ wiped: number; done: boolean }> {
    const rest = this.objects().filter((x) => x.cls !== "UserDO");
    const done = new Set(this.sql.exec<{ name: string }>("SELECT name FROM repl_attached WHERE version = 'wiped'").toArray().map((r) => r.name));
    const todo = rest.filter((x) => !done.has(x.name));
    const n = await this.each(todo, CALLS_PER_STEP - 1, async (x) => {
      await this.call(x.cls, x.name, "wipe");
      this.sql.exec("INSERT INTO repl_attached(name, version) VALUES (?, 'wiped') ON CONFLICT(name) DO UPDATE SET version = 'wiped'", x.name);
    });
    return { wiped: n, done: todo.length <= n };
  }

  /** Non-resendable writes a deposed primary acked alone, as it reported them here; the human re-issues them. */
  reissue(): { method: string; key: string }[] {
    const v = this.sql.exec<{ value: string }>("SELECT value FROM local_meta WHERE key = 'repl.reissue'").toArray()[0]?.value;
    return v ? (JSON.parse(v) as { method: string; key: string }[]) : [];
  }

  private reissueAdd(r: { method: string; key: string }): { ok: true } {
    const list = this.reissue();
    if (!list.some((x) => x.method === r.method && x.key === r.key)) list.push({ method: String(r.method), key: String(r.key) });
    this.sql.exec("INSERT INTO local_meta(key, value) VALUES ('repl.reissue', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(list));
    return { ok: true };
  }

  epochOf(): { epoch: Epoch; primary: CpId } {
    return { epoch: this.o.view().epoch, primary: this.primary() };
  }

  /** The control ops UserDO answers, on top of an object's own. */
  async rpc(op: string, body: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case "replicate":
        return this.replicate(body as { url: string; sync: boolean | null });
      case "join":
        return this.join(body as unknown as Conf);
      case "sync":
        return this.setSync(body.cp as CpId);
      case "progress":
        return this.progress(body as unknown as Progress);
      case "status":
        return this.status();
      case "objects":
        return this.objectStates();
      case "handoff_all":
        return this.handoff(body.to as CpId);
      case "cancel_all":
        return this.cancel();
      case "force_all":
        return this.force(Number(body.acknowledge_lag));
      case "step":
        return this.step();
      case "wipe_step":
        return this.wipeStep();
      case "reissue_add":
        return this.reissueAdd(body as { method: string; key: string });
      default:
        return undefined;
    }
  }
}

