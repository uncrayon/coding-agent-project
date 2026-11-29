// The loops that move one object's log between deployments (§1.2, §1.4): a primary pushes over a
// link P→R, a replica pulls over R→P, a fresh or diverged replica bootstraps from snapshot pages,
// and a replica whose primary went silent follows the highest epoch it can learn of.
import type {
  CpId,
  CpMember,
  Epoch,
  HandoffReply,
  ObjectReplState,
  PullReply,
  RoleView,
  ShipReply,
  SnapshotPage,
  Tip,
} from "@alethio/protocol";
import { stateGet, stateSet } from "./capture.ts";
import type { Net, Reply } from "./outbound.ts";
import { confVersion, ReplObject, SHIP_MAX_BYTES, type Conf } from "./object.ts";
import { resendParked } from "./promote.ts";

export interface Opts {
  tickMs: number;
  secret: string | null;
  /** Hands this object's state, and the version of the conf it holds, to its deployment's UserDO, at most once a second. */
  report?(state: ObjectReplState, head: Tip | null, conf: string): Promise<void>;
  /** Arms the replication alarm at `at` (only ever moves it earlier). */
  schedule(at: number | null): void;
  env?: unknown;
}

const MAX_ROUNDS = 64;
/**
 * How long a read of the replication status keeps an idle leader probing its sync replica. Every
 * visible page reads it every 2 s (apps/web/src/poll.ts), so an unwatched leader sleeps within this.
 */
export const WATCH_MS = 10_000;
/** Ticks between probes of the sync replica while watched, and before one that only pulls counts as gone. */
const PROBE_TICKS = 3;
const PULL_STALE_TICKS = 5;
/** The requests of another deployment that `inbound` admits by replication set. */
const INBOUND = new Set(["ship", "pull", "snapshot", "import", "role", "assume", "release"]);
const isLeader = (r: { role: string } | null) => r !== null && (r.role === "primary" || r.role === "draining");
const sameTip = (a: Tip | null, b: Tip | null) => !!a && !!b && a.seq === b.seq && a.sha === b.sha;
const brief = (body: unknown) => (typeof body === "string" ? body : JSON.stringify(body) ?? "").slice(0, 120);

export class Replicator {
  readonly obj: ReplObject;
  readonly net: Net;
  readonly opts: Opts;
  private running: Promise<void> | null = null;
  private streams = 0;
  private inflight = new Map<CpId, Promise<void>>();
  /**
   * The push hand-off's `assume` call out to `to`, until its reply is applied. The target kicks its
   * own alarm as it assumes, so its first ship can reach us before the reply: read first, that
   * higher epoch deposes us, and `handed` is then refused. A ship or import from `to` waits for this.
   */
  private assuming: { to: CpId; done: Promise<void> } | null = null;
  /** True while no deployment we can reach names a primary (`detached` in status). */
  detached = false;
  private watchedUntil = 0;
  private probedAt: number | null = null;
  private readonly started: number;

  constructor(obj: ReplObject, net: Net, opts: Opts) {
    this.obj = obj;
    this.net = net;
    this.opts = opts;
    this.started = obj.now();
  }

  private get self() {
    return this.obj.self;
  }

  /** The URL this deployment measured for `cp` (link self→cp), if any. */
  outUrl(conf: Conf, cp: CpId): string | null {
    return conf.links.find((l) => l.from === this.self?.cp && l.to === cp)?.url ?? null;
  }

  hasIn(conf: Conf, cp: CpId): boolean {
    return conf.links.some((l) => l.from === cp && l.to === this.self?.cp);
  }

  private path(op: string): string {
    return `/repl/${this.obj.cls}/${encodeURIComponent(this.obj.name() ?? "")}/${op}`;
  }

  /** Every request names this object's replication set; the receiver refuses any other. */
  send(url: string, op: string, body: object): Promise<Reply> {
    return this.net.send(url, this.path(op), { ...body, set: this.obj.set() });
  }

  /** After a commit: ship soon, if anyone is pushed to. */
  kick(): void {
    const conf = this.obj.conf();
    if (conf && this.self && conf.members.some((m) => m.cp !== this.self!.cp)) this.opts.schedule(this.obj.now());
  }

  /**
   * Someone reads the replication status. Nothing else contacts a pushed-to sync replica while the
   * leader has nothing to ship, so for `WATCH_MS` the idle leader asks it its role every
   * `PROBE_TICKS` ticks; unwatched, it sends nothing and can sleep.
   */
  watch(): void {
    const now = this.obj.now();
    if (now >= this.watchedUntil && isLeader(this.obj.role())) this.opts.schedule(now);
    this.watchedUntil = now + WATCH_MS;
  }

  /**
   * Whether the sync replica `cp` looks unreachable from here (`claims_paused`). One we push to
   * counts by the last ship or probe; one that only pulls, by how long ago it last pulled.
   */
  unreachable(cp: CpId): boolean {
    const conf = this.obj.conf();
    const p = this.obj.peer(cp);
    if (conf && this.outUrl(conf, cp)) return p.lastError !== null;
    return this.obj.now() - (p.lastOkAt ?? this.started) > PULL_STALE_TICKS * this.opts.tickMs;
  }

  tick(): Promise<void> {
    this.running ??= this.round().finally(() => (this.running = null));
    return this.running;
  }

  head(): Tip | null {
    return isLeader(this.obj.role()) ? null : this.obj.primaryHead;
  }

  private lastReport = 0;
  private reported = "";

  /** Reports a changed state at most once a second; a change inside the second re-arms the alarm for it. */
  private async round(): Promise<void> {
    try {
      await this.roundInner();
    } catch (e) {
      // The alarm that ran this round is spent: without a new one this object never ships or pulls again.
      console.warn(`repl round ${this.obj.cls} ${this.obj.name()}: ${String(e)}`);
      this.opts.schedule(this.obj.now() + this.opts.tickMs);
      return;
    }
    const c = this.obj.conf();
    if (!this.opts.report || !c) return;
    const state = this.state();
    const head = this.head();
    const conf = confVersion(c);
    const text = JSON.stringify([conf, state.role, state.tip, state.peers.map((p) => [p.cp, p.acked, p.last_error]), head]);
    if (text === this.reported) return;
    const now = this.obj.now();
    if (now - this.lastReport < 1000) return this.opts.schedule(this.lastReport + 1000);
    this.lastReport = now;
    try {
      await this.opts.report(state, head, conf);
      this.reported = text;
    } catch {
      // Status only; a round soon reports again (nothing else may wake an idle object).
      this.opts.schedule(now + 1000);
    }
  }

  private async roundInner(): Promise<void> {
    const conf = this.obj.conf();
    const self = this.self;
    if (!conf || !self || !this.obj.name()) return;
    const r = this.obj.role();
    const others = conf.members.filter((m) => m.cp !== self.cp);
    const tick = this.opts.tickMs;
    if ((r === null && this.obj.mayCreate()) || isLeader(r)) {
      await Promise.all(others.map((m) => this.shipTo(conf, m)));
      const after = this.obj.role();
      if (after?.role === "draining") await this.drained(conf, after.target);
      const lagging = others.some((m) => this.outUrl(conf, m.cp) && !sameTip(this.obj.peer(m.cp).acked, this.obj.tip()));
      if (this.obj.role()?.role === "draining" || lagging) this.opts.schedule(this.obj.now() + tick);
      else if (this.obj.now() < this.watchedUntil) {
        const next = await this.probeSync(conf);
        if (next !== null) this.opts.schedule(next);
      }
      return;
    }
    if (r?.role === "deposed") {
      const url = this.outUrl(conf, r.primary);
      if (url) await this.pullSnapshot(url, r.primary);
      if (this.obj.role()?.role === "deposed") await this.follow(conf);
      const still = this.obj.role();
      if (still?.role === "deposed" && this.detached) this.obj.peer(still.primary).lastError ??= `deposed: epoch ${still.seen} from ${still.primary}, and no deployment reachable from here leads`;
      this.opts.schedule(this.obj.now() + tick);
      return;
    }
    const primary = r?.role === "replica" ? r.primary : conf.primary;
    const url = this.outUrl(conf, primary);
    const pulls = url !== null && !this.hasIn(conf, primary);
    if (pulls) await this.pullFrom(url, primary);
    else if ((r === null || r.role === "fresh") && url && !this.hasIn(conf, primary)) await this.pullSnapshot(url, primary);
    if (this.obj.now() - this.obj.lastContact > 3 * tick) await this.follow(conf);
    const now = this.obj.role();
    if (now?.role === "replica") {
      const back = this.outUrl(conf, now.primary);
      if (back) await resendParked(this, back);
    }
    if (isLeader(this.obj.role())) this.kick();
    this.opts.schedule(this.obj.now() + (pulls ? tick : 3 * tick));
  }

  /** Ships to `m` until it holds our tip; bootstraps it from a snapshot when it cannot continue our log. */
  shipTo(conf: Conf, m: CpMember): Promise<void> {
    const url = this.outUrl(conf, m.cp);
    if (!url) return Promise.resolve();
    const busy = this.inflight.get(m.cp);
    if (busy) return busy;
    const run = this.shipLoop(url, m.cp).finally(() => this.inflight.delete(m.cp));
    this.inflight.set(m.cp, run);
    return run;
  }

  private async shipLoop(url: string, cp: CpId): Promise<void> {
    const self = this.self!;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const r = this.obj.role();
      if (!isLeader(r)) return;
      const p = this.obj.peer(cp);
      const t = this.obj.tip();
      if (p.acked && p.acked.seq >= t.seq) return;
      const entries = p.acked ? this.obj.entriesAfter(p.acked.seq) : [];
      if (p.acked && !entries.length) return this.snapshotTo(url, cp);
      const res = await this.send(url, "ship", { from: self.cp, schema: this.obj.schema(), epoch: (r as { epoch: Epoch }).epoch, prev: p.acked ?? t, entries, head: t });
      if (res.status !== 200) {
        p.lastError = `ship: ${res.status} ${brief(res.body)}`;
        return;
      }
      const reply = res.body as ShipReply;
      if (reply.ok) {
        this.obj.acked(cp, reply.tip);
        continue;
      }
      if (reply.reason === "mismatch") {
        if (sameTip(this.obj.tipAt(reply.tip.seq), reply.tip)) {
          this.obj.acked(cp, reply.tip);
          continue;
        }
        return this.snapshotTo(url, cp);
      }
      if (reply.reason === "need_snapshot") return this.snapshotTo(url, cp);
      if (reply.reason === "stale_epoch") {
        p.lastError = `ship: stale_epoch, ${cp} saw epoch ${reply.epoch} from ${reply.primary}`;
        this.obj.store.tx(() => this.obj.fence(reply.epoch, reply.primary, null));
        return;
      }
      p.lastError = `ship: ${reply.reason}`;
      return;
    }
  }

  /**
   * A watched leader that pushes to a sync replica asks it its role, at most once every
   * `PROBE_TICKS` ticks since it last heard from it or asked. Returns when to probe next, or null
   * when there is no such replica.
   */
  private async probeSync(conf: Conf): Promise<number | null> {
    const sync = conf.members.find((m) => m.sync && m.cp !== this.self?.cp);
    const url = sync ? this.outUrl(conf, sync.cp) : null;
    if (!sync || !url) return null;
    const p = this.obj.peer(sync.cp);
    const every = PROBE_TICKS * this.opts.tickMs;
    const last = Math.max(p.lastOkAt ?? -Infinity, this.probedAt ?? -Infinity);
    if (this.obj.now() - last < every) return last + every;
    this.probedAt = this.obj.now();
    const res = await this.send(url, "role", {});
    if (res.status === 200 && typeof (res.body as RoleView | null)?.role === "string") {
      p.lastOkAt = this.obj.now();
      if (sameTip(p.acked, this.obj.tip())) p.lastError = null;
    } else p.lastError = `probe: ${res.status} ${brief(res.body)}`;
    return this.probedAt + every;
  }

  /** Pushes snapshot pages (`import`) to `cp`; its ack is the snapshot's `as_of`. */
  private async snapshotTo(url: string, cp: CpId): Promise<void> {
    const self = this.self!;
    let cursor = null;
    let restarts = 0;
    const stream = `${self.cp}-${++this.streams}`;
    for (let i = 0; i < 100_000; i++) {
      const page = this.obj.snapshot({ from: cp, schema: this.obj.schema(), cursor, stream });
      if ("error" in page) {
        this.obj.peer(cp).lastError = `snapshot: ${page.error}`;
        return;
      }
      const res = await this.send(url, "import", { ...page, from: self.cp, first: cursor === null, until: page.next ? null : this.obj.tip(), stream });
      const body = res.body as { ok: boolean; reason?: string; epoch?: Epoch };
      if (res.status === 200 && !body.ok && body.reason === "restart" && ++restarts <= 3) {
        cursor = null;
        continue;
      }
      if (res.status !== 200 || !body.ok) {
        this.obj.peer(cp).lastError = `import: ${res.status} ${body?.reason ?? ""}`;
        if (body?.reason === "stale_epoch" && body.epoch) this.obj.store.tx(() => this.obj.fence(body.epoch!, cp, null));
        return;
      }
      if (!page.next) {
        this.obj.acked(cp, page.as_of);
        return;
      }
      cursor = page.next;
    }
  }

  /** A draining source whose target holds its tip asks the target to assume (push hand-off). */
  private async drained(conf: Conf, target: CpId): Promise<void> {
    const url = this.outUrl(conf, target);
    if (!url || stateGet(this.obj.sql, "handoff_go") !== "1" || this.obj.busy()) return;
    const t = this.obj.tip();
    if (!sameTip(this.obj.peer(target).acked, t)) return;
    const done = this.assumeAt(url, target, t);
    this.assuming = { to: target, done };
    try {
      await done;
    } finally {
      this.assuming = null;
    }
  }

  private async assumeAt(url: string, target: CpId, t: Tip): Promise<void> {
    const res = await this.send(url, "assume", { from: this.self!.cp, tip: t, mode: "handoff" });
    const reply = res.body as HandoffReply;
    if (res.status !== 200 || !reply.ok) return;
    this.obj.store.tx(() => {
      this.obj.transition({ on: "handed", primary: target });
      this.obj.fence(reply.epoch, target, null);
      stateSet(this.obj.sql, "handoff_go", null);
    });
  }

  /** A replica pulling over its own link: entries, a hand-off it is the target of, or a snapshot. */
  private async pullFrom(url: string, primary: CpId): Promise<void> {
    const self = this.self!;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const r = this.obj.role();
      if (r === null || r.role === "fresh") return this.pullSnapshot(url, primary);
      if (r.role !== "replica") return;
      const t = this.obj.tip();
      const res = await this.send(url, "pull", { from: self.cp, schema: this.obj.schema(), seen: this.obj.seen(), after: t, max_bytes: SHIP_MAX_BYTES });
      const p = this.obj.peer(primary);
      if (res.status !== 200) {
        p.lastError = `pull: ${res.status} ${brief(res.body)}`;
        return;
      }
      const reply = res.body as PullReply;
      if (!reply.ok) {
        p.lastError = `pull: ${reply.reason}`;
        if (reply.reason === "schema_mismatch") return;
        await this.pullSnapshot(url, primary);
        continue;
      }
      p.lastError = null;
      this.obj.lastContact = this.obj.now();
      this.obj.primaryHead = reply.tip;
      this.obj.primaryView = reply.role as { role: string; target?: CpId };
      if (!reply.entries.length && sameTip(t, reply.tip)) this.obj.store.tx(() => this.obj.consistentAt(reply.tip));
      if (!isLeader(reply.role)) {
        if (reply.role.role === "replica" && reply.role.primary === self.cp && sameTip(t, reply.role.tip)) {
          this.obj.store.tx(() => this.obj.promote("handoff", null));
          this.kick();
        }
        return;
      }
      if (reply.entries.length) {
        const s = this.obj.ship({ from: primary, schema: this.obj.schema(), epoch: reply.role.epoch, prev: t, entries: reply.entries });
        if (!s.ok && s.reason !== "stale_epoch") await this.pullSnapshot(url, primary);
        if (!s.ok && s.reason === "stale_epoch") return;
        continue;
      }
      if (reply.handoff_to === self.cp && sameTip(t, reply.tip)) {
        const rel = await this.send(url, "release", { from: self.cp, tip: t });
        const h = rel.body as HandoffReply;
        if (rel.status === 200 && h.ok) {
          this.obj.store.tx(() => this.obj.promote("handoff", null));
          this.kick();
        }
      }
      return;
    }
  }

  /** Bootstraps from `primary`'s snapshot pages: a fresh replica, or a deposed primary re-snapshotting. */
  async pullSnapshot(url: string, primary: CpId): Promise<void> {
    const self = this.self!;
    let cursor = null;
    let restarts = 0;
    const stream = `${self.cp}-${++this.streams}`;
    for (let i = 0; i < 100_000; i++) {
      const res = await this.send(url, "snapshot", { from: self.cp, schema: this.obj.schema(), cursor, stream });
      const p = this.obj.peer(primary);
      if (res.status !== 200) {
        p.lastError = `snapshot: ${res.status} ${brief(res.body)}`;
        return;
      }
      const page = res.body as SnapshotPage | { error: string };
      if ("error" in page) {
        if (page.error !== "restart" || ++restarts > 3) {
          p.lastError = `snapshot: ${primary} answered ${page.error}`;
          return;
        }
        cursor = null;
        continue;
      }
      const imp = this.obj.importPage(page, primary, cursor === null, null, stream);
      if (!imp.ok && imp.reason === "restart" && ++restarts <= 3) {
        cursor = null;
        continue;
      }
      p.lastError = imp.ok ? null : `import here: ${imp.reason} (epoch ${imp.epoch})`;
      if (imp.ok && imp.done) {
        const role = await this.send(url, "role", {});
        const tip = (role.body as RoleView | null)?.tip;
        this.obj.store.tx(() => this.obj.consistentAt(role.status === 200 && tip ? tip : { ...page.as_of, seq: Number.MAX_SAFE_INTEGER }));
      }
      if (!imp.ok || imp.done) return;
      cursor = page.next;
    }
  }

  /** The follow rule: ask every deployment we reach for its role and follow the highest-epoch primary. */
  async follow(conf: Conf): Promise<void> {
    let best: { cp: CpId; view: RoleView } | null = null;
    const asked = conf.members.flatMap((m) => {
      const url = m.cp === this.self?.cp ? null : this.outUrl(conf, m.cp);
      return url ? [{ cp: m.cp, reply: this.send(url, "role", {}) }] : [];
    });
    for (const { cp, reply } of asked) {
      const res = await reply;
      const view = res.body as RoleView;
      if (res.status === 200 && isLeader(view) && (!best || view.epoch > best.view.epoch)) best = { cp, view };
    }
    this.detached = best === null;
    if (best) {
      const b = best;
      this.obj.store.tx(() => this.obj.transition({ on: "epoch", epoch: b.view.epoch, primary: b.cp }));
      this.obj.lastContact = this.obj.now();
    }
  }

  /** `ack=replicated`: resolves when the sync replica holds `seq`, "unknown" after `ms`. */
  async replicated(seq: number, ms: number): Promise<"replicated" | "unknown"> {
    const conf = this.obj.conf();
    const sync = conf?.members.find((m) => m.sync && m.cp !== this.self?.cp);
    if (!conf || !sync) return "replicated";
    if (this.outUrl(conf, sync.cp)) void this.shipTo(conf, sync);
    const ok = await this.obj.waitAcked(sync.cp, seq, ms);
    return ok && isLeader(this.obj.role()) ? "replicated" : "unknown";
  }

  state(): ObjectReplState {
    const v = this.obj.view();
    return {
      name: this.obj.name() ?? ("" as ObjectReplState["name"]),
      class: this.obj.cls,
      role: v.role,
      epoch: v.epoch,
      tip: v.tip,
      peers: [...this.obj.peers].map(([cp, p]) => ({ cp, acked: p.acked, last_ok_at: p.lastOkAt === null ? null : new Date(p.lastOkAt).toISOString(), last_error: p.lastError })),
    };
  }

  /**
   * The requests another deployment sends (`POST /repl/:class/:name/<op>`), synchronous over SQL.
   * Each must name this object's replication set, checked before anything else; `role` is also
   * introspection, so it answers without a set too. Undefined for any other op.
   */
  inbound(op: string, body: unknown): unknown {
    const o = this.obj;
    const b = (body ?? {}) as Record<string, unknown>;
    if (op === "role" && b.set === undefined) return o.view();
    if (!INBOUND.has(op)) return undefined;
    const refused = o.admits(b.set);
    if (refused) return refused;
    switch (op) {
      case "ship": {
        const reply = o.ship(b as never);
        // UserDO's log names the objects this deployment must attach: its sweep runs on the alarm.
        if (reply.ok && o.cls === "UserDO") this.opts.schedule(o.now());
        return reply;
      }
      case "pull": {
        // A pull is how a replica that this deployment cannot reach acks: report the new position
        // (rounds report state), or the user's status would show it behind until our next write.
        const from = b.from as CpId;
        const before = o.peer(from).acked?.seq ?? -1;
        const reply = o.pull(b as never);
        if ((o.peer(from).acked?.seq ?? -1) > before) this.opts.schedule(o.now() + 1000);
        return reply;
      }
      case "snapshot":
        return o.snapshot(b as never);
      case "import":
        return o.importPage(b as never, b.from as CpId, b.first === true, (b.until as Tip | null) ?? null, String(b.stream ?? ""));
      case "role":
        return o.view();
      case "assume": {
        const reply = o.assume(b.from as CpId, b.tip as Tip);
        if (reply.ok) this.kick();
        return reply;
      }
      default:
        return o.release(b.from as CpId, b.tip as Tip);
    }
  }

  /** `POST /repl/:class/:name/<op>` and the local control ops UserDO sends its own objects. */
  async rpc(op: string, msg: unknown): Promise<unknown> {
    const { body } = (msg ?? {}) as { body?: unknown };
    const o = this.obj;
    const b = (body ?? {}) as Record<string, unknown>;
    if (this.assuming && (op === "ship" || op === "import") && b.from === this.assuming.to) await this.assuming.done.catch(() => {});
    const reply = this.inbound(op, body);
    if (reply !== undefined) return reply;
    switch (op) {
      case "digest":
        return o.digest();
      case "schema":
        return o.schema();
      case "set":
        return o.set();
      case "state":
        return this.state();
      case "has_cmd":
        return { present: o.hasCmd(b.cmd as never) };
      case "attach":
        o.store.tx(() => o.attach(b as unknown as Conf));
        this.opts.schedule(o.now());
        return { ok: true, state: this.state() };
      case "handoff": {
        const ok = o.store.tx(() => {
          o.ensureCreated();
          const r = o.role();
          if (r?.role === "draining" && r.target === b.target) return true;
          const moved = o.transition({ on: "handoff", target: b.target as CpId, since: new Date(o.now()).toISOString() });
          if (moved) stateSet(o.sql, "handoff_go", b.go ? "1" : null);
          return moved;
        });
        this.opts.schedule(o.now());
        return { ok, state: this.state() };
      }
      case "assume_now": {
        o.store.tx(() => stateSet(o.sql, "handoff_go", "1"));
        this.opts.schedule(o.now());
        const ok = o.role()?.role === "draining";
        // With `tick`, the push to the target runs now, so the reply already says whether it took over.
        if (b.tick !== true) return { ok };
        if (ok) await this.tick();
        return { ok, state: this.state() };
      }
      case "cancel":
        return { ok: o.store.tx(() => (stateSet(o.sql, "handoff_go", null), o.transition({ on: "cancel" }))) };
      case "force": {
        const r = o.role();
        const epoch = o.store.tx(() => o.promote("force", r?.role === "replica" ? r.primary : null));
        if (epoch !== null) this.kick();
        return { ok: epoch !== null, epoch, state: this.state() };
      }
      case "tick":
        await this.tick();
        return this.state();
      case "quarantine":
        return { parked: o.parked().length, not_resendable: o.notResendable() };
      default:
        return { error: "unknown_op", op };
    }
  }
}
