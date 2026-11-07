// One replicated object on one deployment: its role, its log, and every inbound replication op
// (§1.2 to §1.4). Synchronous over SQL, so the Durable Object and the seeded simulation run the same
// code; the async loops that call other deployments live in transport.ts and promote.ts.
import type {
  CpEndpoint,
  CpId,
  CpLink,
  CpMember,
  DigestReply,
  Epoch,
  EpochEntryBody,
  HandoffReply,
  ObjectName,
  PullReply,
  PullRequest,
  ReplClass,
  ReplEntry,
  ResendCmd,
  RoleView,
  SetId,
  ShipBatch,
  ShipReply,
  SnapshotPage,
  SnapshotRequest,
  Tip,
} from "@alethio/protocol";
import { createHash } from "node:crypto";
import { applyEntry, ApplyError, base, cut, entriesAfter, entryAt, installCapture, setCapture, stateGet, stateSet, tableMap, tip, tipAt, type Sql, type Table } from "./capture.ts";
import { ackReplicated, ON_EPOCH } from "./classes.ts";
import { digestTables } from "./digest.ts";
import { entrySha, GENESIS_SHA } from "./jcs.ts";
import { epochOf, nextEpoch, step, type Role, type RoleEvent } from "./role.ts";
import { exportPage, importRows, wipeTables } from "./snapshot.ts";

export interface Store {
  sql: Sql;
  tx<T>(fn: () => T): T;
}

/** This deployment, from `ALETHIO_CP_*`; null on an M3-style single deployment. */
export interface Self {
  cp: CpId;
  index: number;
  url: string;
}

/** The user's deployment set as `UserDO` last told this object (`attach`). */
export interface Conf {
  name: ObjectName;
  /** The replication set this object belongs to; every inbound request must name it. */
  set: SetId;
  /** The deployment UserDO names primary; a fresh object pulls from it. */
  primary: CpId;
  userEpoch: Epoch;
  members: CpMember[];
  links: CpLink[];
}

export interface Peer {
  acked: Tip | null;
  lastOkAt: number | null;
  lastError: string | null;
}

export type Refusal = { status: number; error: { error: "read_only"; primary: CpEndpoint | null } | { error: "draining"; retry_after_ms: number } };
/** A request of another replication set, or to an object no set attached yet. */
export type WrongSet = { status: 409; error: { error: "wrong_set"; set: SetId | null } };

/** Before any deployment index exists: M1 to M3 objects are at epoch 16 (round 1, index 0). */
export const M3_EPOCH = 16 as Epoch;
export const SHIP_MAX_ENTRIES = 256;
export const SHIP_MAX_BYTES = 4 << 20;
/** An import with no page for this long may be replaced by another stream. */
const IMPORT_IDLE_MS = 5_000;

const iso = (ms: number) => new Date(ms).toISOString();

const sameTip = (a: Tip | null, b: Tip | null) => !!a && !!b && a.seq === b.seq && a.sha === b.sha;

/** Names the conf an object is attached with, whichever object it is: UserDO's sweep re-attaches every object whose version differs. */
export function confVersion(conf: Conf): string {
  const { name: _n, ...rest } = conf;
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 16);
}

export class ReplObject {
  readonly store: Store;
  readonly cls: ReplClass;
  readonly self: Self | null;
  readonly now: () => number;
  private tables: Map<string, Table> | null = null;
  /** In memory: losing them costs one probe round trip, never correctness, and no rows written. */
  readonly peers = new Map<CpId, Peer>();
  private waiters: { cp: CpId; seq: number; resolve: () => void }[] = [];
  /** When the primary last shipped to us or answered our pull. */
  lastContact: number;
  /** The primary's tip as last seen in a ship or pull reply: a replica's lag is measured against it. */
  primaryHead: Tip | null = null;
  /** The primary's role as the last pull saw it: a replica that is the target of its hand-off knows it is next. */
  primaryView: { role: string; target?: CpId } | null = null;
  /** Runs once when this deployment becomes primary by promotion (the class's `onPromoted`). */
  onPromoted: ((mode: "handoff" | "force", previous: CpId) => void) | null = null;
  /** Runs once when this deployment stops leading: `to` is the new primary, `deposed` when it learned of a force. */
  onDemoted: ((to: CpId, deposed: boolean) => void) | null = null;
  /** Snapshot page size; tests lower it to force many pages. */
  pageBytes = 1 << 20;

  constructor(store: Store, cls: ReplClass, self: Self | null, now: () => number = Date.now) {
    this.store = store;
    this.cls = cls;
    this.self = self;
    this.now = now;
    this.lastContact = now();
  }

  get sql(): Sql {
    return this.store.sql;
  }

  /** Called after every migration: regenerates triggers and forgets the cached table list. */
  install(): void {
    installCapture(this.sql, this.cls);
    this.tables = null;
  }

  captured(): Map<string, Table> {
    return (this.tables ??= tableMap(this.sql, this.cls));
  }

  schema(): number {
    return Number(this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").toArray()[0]?.value ?? 0);
  }

  // ---------- state ----------

  role(): Role | null {
    const r = stateGet(this.sql, "role");
    return r ? (JSON.parse(r) as Role) : null;
  }

  private setRole(r: Role): void {
    stateSet(this.sql, "role", JSON.stringify(r));
    if (epochOf(r) > this.seen()) stateSet(this.sql, "seen", String(epochOf(r)));
  }

  seen(): Epoch {
    return Number(stateGet(this.sql, "seen") ?? 0) as Epoch;
  }

  private see(epoch: Epoch): void {
    if (epoch > this.seen()) stateSet(this.sql, "seen", String(epoch));
  }

  /** Applies a role event through the transition table; false when the table refuses it. */
  transition(ev: RoleEvent, prev: Tip | null = null): boolean {
    const from = this.role();
    const s = step(from, ev);
    if (!s.ok) return false;
    this.setRole(s.role);
    // The drain waits for the target to ack our tip; an ack it gave before the fence may come from a copy wiped since.
    if (ev.on === "handoff") this.peer(ev.target).acked = null;
    // A leader that learns of a higher epoch parks what it may have acked alone, whichever path told it.
    const led = from?.role === "primary" || from?.role === "draining";
    if (led && s.role.role === "deposed") this.park(this.agreedSeq(prev));
    if (led && (s.role.role === "deposed" || s.role.role === "replica")) this.onDemoted?.(s.role.primary, s.role.role === "deposed");
    return true;
  }

  conf(): Conf | null {
    const c = stateGet(this.sql, "conf");
    return c ? (JSON.parse(c) as Conf) : null;
  }

  /** The replication set of this object's last attach; null before any. */
  set(): SetId | null {
    return this.conf()?.set ?? null;
  }

  /** Null when `set` is this object's set; otherwise the refusal, decided before anything is read or written. */
  admits(set: unknown): WrongSet | null {
    const mine = this.set();
    return mine !== null && set === mine ? null : { status: 409, error: { error: "wrong_set", set: mine } };
  }

  name(): ObjectName | null {
    return this.conf()?.name ?? (stateGet(this.sql, "name") as ObjectName | null);
  }

  tip(): Tip {
    return tip(this.sql);
  }

  view(): RoleView {
    const r = this.role() ?? (this.mayCreate() ? null : ({ role: "fresh" } as const));
    const primary = r === null || r.role === "primary" || r.role === "draining" ? (this.self?.cp ?? null) : r.role === "fresh" ? null : r.primary;
    return { role: r?.role ?? "primary", epoch: r ? epochOf(r) : this.initialEpoch(), primary, tip: this.tip() };
  }

  endpoint(cp: CpId | null): CpEndpoint | null {
    const m = cp ? this.conf()?.members.find((x) => x.cp === cp) : undefined;
    return m ? { cp: m.cp, index: m.index, url: m.url } : null;
  }

  /** The epoch a first write starts at: the user's epoch once attached, else round 1 of this deployment. */
  initialEpoch(): Epoch {
    return this.conf()?.userEpoch ?? ((this.self ? 16 + this.self.index : M3_EPOCH) as Epoch);
  }

  /** No role yet: this deployment may create the object only if UserDO names it primary (or no set is configured). */
  mayCreate(): boolean {
    const c = this.conf();
    return !c || !this.self || c.primary === this.self.cp;
  }

  /**
   * Writes that passed `writable()` and have not committed yet. A method may await between the two,
   * so the role can change under it; the hand-over waits for this to reach 0 (`drained`, `release`).
   */
  inFlight = 0;

  private lastWrite = 0;

  writable(): Refusal | null {
    const refusal = this.wouldRefuse();
    if (!refusal) {
      this.inFlight++;
      this.lastWrite = this.now();
    }
    return refusal;
  }

  /** Writes still between `writable()` and `commit()`; a count no write touched for 10 s is a leak, not a write. */
  busy(): boolean {
    if (this.inFlight > 0 && this.now() - this.lastWrite > 10_000) this.inFlight = 0;
    return this.inFlight > 0;
  }

  /** What `writable()` would answer, without counting a write in flight (for probes). */
  wouldRefuse(): Refusal | null {
    const r = this.role();
    if (r === null && !this.mayCreate()) return { status: 409, error: { error: "read_only", primary: this.endpoint(this.conf()!.primary) } };
    if (r === null || r.role === "primary") return null;
    if (r.role === "draining") return { status: 503, error: { error: "draining", retry_after_ms: 200 } };
    return { status: 409, error: { error: "read_only", primary: this.endpoint(r.role === "fresh" ? null : r.primary) } };
  }

  // ---------- writing ----------

  /** The epoch entry (M0-4 rule 1): one `epochs` put, plus the class's own marker rows. */
  private writeEpoch(body: EpochEntryBody): ReplEntry {
    const stash = this.sql.exec<{ t: string; op: string; data: string }>("SELECT t, op, data FROM repl_pending ORDER BY id").toArray();
    this.sql.exec("DELETE FROM repl_pending");
    this.sql.exec("INSERT INTO epochs(epoch, body) VALUES (?, ?) ON CONFLICT(epoch) DO UPDATE SET body = excluded.body", body.epoch, JSON.stringify(body));
    ON_EPOCH[this.cls]?.(this.sql, body, iso(this.now()));
    const [e] = cut(this.sql, null, body.epoch, iso(this.now()), "epoch");
    for (const p of stash) this.sql.exec("INSERT INTO repl_pending(t, op, data) VALUES (?, ?, ?)", p.t, p.op, p.data);
    return e!;
  }

  /**
   * Cuts `repl_pending` into entries. A first write makes this deployment the primary and writes
   * the initial epoch entry before the write's own changes. Pending rows on a deployment that is not
   * primary come from derived writes (an alarm); they are dropped so the log never forks.
   */
  commit(cmd: ResendCmd | null): ReplEntry[] {
    if (this.inFlight > 0) this.inFlight--;
    let r = this.role();
    if (r === null) {
      const pending = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM repl_pending").toArray()[0]!.n;
      if (!pending) return [];
      if (!this.mayCreate()) {
        this.sql.exec("DELETE FROM repl_pending");
        return [];
      }
      const epoch = this.initialEpoch();
      this.transition({ on: "create", epoch });
      this.writeEpoch({ epoch, primary: this.self?.cp ?? ("local" as CpId), mode: "initial", previous: null, forced_from: null });
      r = this.role()!;
    }
    // A write that began while primary may commit after the fence (draining) or after a higher
    // epoch was met (deposed): it was or will be acked, so it is logged, and parked when deposed.
    if (r.role === "deposed") {
      const before = this.tip().seq;
      const out = cut(this.sql, cmd, r.epoch, iso(this.now()));
      if (out.length) this.park(before);
      return out;
    }
    if (r.role !== "primary" && r.role !== "draining") {
      this.sql.exec("DELETE FROM repl_pending");
      return [];
    }
    return cut(this.sql, cmd, r.epoch, iso(this.now()));
  }

  /** An object never written here but primary by the set's choice gets its initial epoch entry now (before a hand-off). */
  ensureCreated(): void {
    if (this.role() !== null || !this.mayCreate()) return;
    const epoch = this.initialEpoch();
    this.transition({ on: "create", epoch });
    this.writeEpoch({ epoch, primary: this.self?.cp ?? ("local" as CpId), mode: "initial", previous: null, forced_from: null });
  }

  /**
   * `attach`: UserDO names this object and the replication set. Joining another set than the one it
   * holds drops what it holds, which is that set's history; only rows written here before any set
   * (a primary by default) on the deployment the set names primary are the user's own and stay.
   * A primary behind the user's epoch moves up to it. On the set's primary an object with no role
   * gets its initial epoch entry, so every object of the set has a log for its members to follow
   * and to count lag against, even one nothing wrote yet. What each peer acked was under the conf
   * before this one, and a member may have been wiped and replicated to again since (replicate
   * re-measures its links, which changes the conf): every peer is asked afresh, and one that holds
   * nothing answers `need_snapshot`.
   */
  attach(conf: Conf): void {
    for (const p of this.peers.values()) p.acked = null;
    const r = this.role();
    const held = this.set();
    const own = held === null && (r === null || (r.role === "primary" && conf.primary === this.self?.cp));
    stateSet(this.sql, "conf", JSON.stringify(conf));
    if (conf.set !== held && !own) this.leaveSet();
    else if ((r?.role === "primary" || r?.role === "draining") && this.self && conf.primary !== this.self.cp && conf.userEpoch > r.epoch) {
      // The user's set moved to a newer epoch elsewhere (a force) while this object had nothing to
      // ship, so no reply ever fenced it: it is deposed now, as that reply would have done.
      this.fence(conf.userEpoch, conf.primary, null);
    } else if (r?.role === "primary" && conf.userEpoch > r.epoch && this.self && conf.userEpoch % 16 === this.self.index) {
      this.setRole({ role: "primary", epoch: conf.userEpoch });
      this.writeEpoch({ epoch: conf.userEpoch, primary: this.self.cp, mode: "initial", previous: r.epoch, forced_from: null });
    }
    if (this.self) this.ensureCreated();
  }

  /** Mints the next epoch and writes its entry: the replica becomes primary. */
  promote(mode: "handoff" | "force", forcedFrom: CpId | null): Epoch | null {
    const r = this.role();
    if (!this.self || r?.role !== "replica" || !this.consistent()) return null;
    const epoch = nextEpoch(Math.max(this.seen(), r.epoch), this.self.index);
    const t = this.tip();
    if (!this.transition({ on: mode === "force" ? "force" : "assume", epoch })) return null;
    this.writeEpoch({ epoch, primary: this.self.cp, mode, previous: r.epoch, forced_from: forcedFrom ? { cp: forcedFrom, seq: t.seq, sha: t.sha } : null });
    this.onPromoted?.(mode, r.primary);
    this.commit(null);
    return epoch;
  }

  // ---------- inbound ops ----------

  /**
   * The fence every inbound op passes: an epoch below what this object has seen is stale. A primary
   * meeting a higher epoch is deposed at once, before it can ack another write.
   */
  fence(epoch: Epoch, from: CpId, prev: Tip | null): { ok: true } | { ok: false; epoch: Epoch; primary: CpId } {
    const seen = this.seen();
    const r = this.role();
    if (epoch < seen || (r && r.role !== "fresh" && epoch < r.epoch)) {
      const primary = r && r.role !== "fresh" && r.role !== "primary" && r.role !== "draining" ? r.primary : (this.self?.cp ?? from);
      return { ok: false, epoch: Math.max(seen, epochOf(r ?? { role: "fresh" })) as Epoch, primary };
    }
    if (r === null) this.setRole({ role: "fresh" });
    this.transition({ on: "epoch", epoch, primary: from }, prev);
    this.see(epoch);
    return { ok: true };
  }

  /** The highest seq at which our log provably equals the new primary's: its idea of our tip, if our sha there matches. */
  private agreedSeq(prev: Tip | null): number {
    if (prev && sameTip(tipAt(this.sql, prev.seq), prev)) return prev.seq;
    const others = (this.conf()?.members ?? []).filter((m) => m.cp !== this.self?.cp);
    const acked = others.map((m) => this.peers.get(m.cp)?.acked?.seq ?? null);
    return others.length && acked.every((s) => s !== null) ? Math.min(...(acked as number[])) : base(this.sql).seq;
  }

  /** The set was admitted by `Replicator.inbound`; the object methods take what is left. */
  ship(b: Omit<ShipBatch, "set">): ShipReply {
    return this.store.tx((): ShipReply => {
      if (b.schema !== this.schema()) return { ok: false, reason: "schema_mismatch", schema: this.schema() };
      const f = this.fence(b.epoch, b.from, b.prev);
      if (!f.ok) return { ok: false, reason: "stale_epoch", epoch: f.epoch, primary: f.primary };
      const r = this.role()!;
      if (r.role === "fresh" || r.role === "deposed" || stateGet(this.sql, "import")) return { ok: false, reason: "need_snapshot" };
      if (r.role !== "replica") return { ok: false, reason: "mismatch", tip: this.tip() };
      this.lastContact = this.now();
      const mine = this.tip();
      if (!sameTip(mine, b.prev)) return { ok: false, reason: "mismatch", tip: mine };
      this.applyAll(b.entries, mine);
      if (!this.consistentSoFar()) {
        this.forget();
        return { ok: false, reason: "need_snapshot" };
      }
      const head = (b as ShipBatch & { head?: Tip }).head;
      if (head) this.primaryHead = head;
      if (head && sameTip(this.tip(), head)) this.consistentAt(head);
      return { ok: true, tip: this.tip() };
    });
  }

  /** Checks the chain and applies `entries` after `from` with capture off. */
  applyAll(entries: ReplEntry[], from: Tip): void {
    let prev = from;
    setCapture(this.sql, false);
    try {
      for (const e of entries) {
        const { sha, ...body } = e;
        if (e.seq !== prev.seq + 1 || entrySha(prev.sha, body) !== sha) throw new ApplyError(`entry ${e.seq} does not chain from ${prev.seq}`);
        applyEntry(this.sql, this.captured(), e);
        if (e.kind === "epoch") {
          const put = e.changes.find((c) => c.op === "put" && c.t === "epochs");
          const body = put && put.op === "put" ? (JSON.parse(String(put.row.body)) as EpochEntryBody) : null;
          if (body) this.transition({ on: "epoch", epoch: body.epoch, primary: body.primary });
        }
        this.see(e.epoch);
        prev = { seq: e.seq, epoch: e.epoch, sha: e.sha };
      }
    } finally {
      setCapture(this.sql, true);
    }
  }

  pull(req: Omit<PullRequest, "set">): PullReply {
    return this.store.tx((): PullReply => {
      if (req.schema !== this.schema()) return { ok: false, reason: "schema_mismatch", tip: null, schema: this.schema() };
      const r = this.role();
      if (req.seen > (r ? epochOf(r) : 0) && (r === null || r.role === "primary" || r.role === "draining")) {
        this.transition({ on: "epoch", epoch: req.seen, primary: req.from }, req.after);
        this.see(req.seen);
      }
      const role = this.view();
      const empty: PullReply = { ok: true, role, entries: [], tip: role.tip, handoff_to: null };
      if (role.role !== "primary" && role.role !== "draining") return empty;
      if (req.after.seq < base(this.sql).seq) return { ok: false, reason: "need_snapshot", tip: role.tip, schema: null };
      if (!sameTip(tipAt(this.sql, req.after.seq), req.after)) return { ok: false, reason: "mismatch", tip: role.tip, schema: null };
      this.acked(req.from, req.after);
      // Null for an object that has written nothing yet (a primary by default).
      const now = this.role();
      const entries = entriesAfter(this.sql, req.after.seq, SHIP_MAX_ENTRIES, Math.min(req.max_bytes, SHIP_MAX_BYTES));
      return { ok: true, role, entries, tip: role.tip, handoff_to: now?.role === "draining" && now.target === req.from && stateGet(this.sql, "handoff_go") === "1" ? now.target : null };
    });
  }

  /** One page for `req.from`. `as_of` is fixed at its first page; a page asked for after we lost it is `restart`. */
  snapshot(req: Omit<SnapshotRequest, "set"> & { stream?: string; read_only?: boolean }): SnapshotPage | { error: "schema_mismatch" | "not_primary" | "restart" } {
    if (req.schema !== this.schema()) return { error: "schema_mismatch" };
    const r = this.role();
    // A consistent replica serves pages too (read-only digests); only a leader's pages bootstrap a replica.
    const leader = r === null || r.role === "primary" || r.role === "draining";
    const readable = leader || (req.read_only === true && r.role === "replica" && !stateGet(this.sql, "import") && this.consistent());
    if (!readable) return { error: "not_primary" };
    const k = `${req.from}/${req.stream ?? ""}`;
    if (!req.cursor) this.exportAsOf.set(k, this.tip());
    const asOf = this.exportAsOf.get(k);
    if (!asOf) return { error: "restart" };
    const page = exportPage(this.sql, [...this.captured().values()], req.cursor, asOf, this.schema(), this.pageBytes);
    if (!page.next) this.exportAsOf.delete(k);
    return page;
  }

  private exportAsOf = new Map<string, Tip>();

  /**
   * One snapshot page into this deployment. The first page starts the import: every captured table
   * and the log are emptied first. A later page must continue the import in progress (same source
   * and `as_of`), else `restart`: two interleaved imports would leave tables half copied. The last
   * page sets the log's base to `as_of`.
   */
  importPage(
    page: SnapshotPage,
    from: CpId,
    first: boolean,
    until: Tip | null = null,
    stream = "",
  ): { ok: true; done: boolean } | { ok: false; reason: "stale_epoch" | "schema_mismatch" | "not_replica" | "restart" | "busy"; epoch: Epoch } {
    return this.store.tx(() => {
      if (page.schema !== this.schema()) return { ok: false as const, reason: "schema_mismatch" as const, epoch: this.seen() };
      const r = this.role();
      if (r?.role === "primary" || r?.role === "draining") {
        const f = this.fence(page.as_of.epoch, from, null);
        if (!f.ok || this.role()?.role !== "deposed") return { ok: false as const, reason: "not_replica" as const, epoch: this.seen() };
      } else if (page.as_of.epoch < this.seen()) return { ok: false as const, reason: "stale_epoch" as const, epoch: this.seen() };
      const tables = [...this.captured().values()];
      const raw = stateGet(this.sql, "import");
      const current = raw ? (JSON.parse(raw) as { key: string; at: number }) : null;
      const key = JSON.stringify({ from, as_of: page.as_of, stream });
      if (first && current && current.key !== key && this.now() - current.at < IMPORT_IDLE_MS) return { ok: false as const, reason: "busy" as const, epoch: this.seen() };
      if (!first && current?.key !== key) return { ok: false as const, reason: "restart" as const, epoch: this.seen() };
      setCapture(this.sql, false);
      try {
        if (first) {
          if (r === null) this.setRole({ role: "fresh" });
          wipeTables(this.sql, tables);
          this.sql.exec("DELETE FROM repl_log");
        }
        stateSet(this.sql, "import", JSON.stringify({ key, at: this.now() }));
        const t = this.captured().get(page.table);
        if (t) importRows(this.sql, t, page.rows);
      } finally {
        setCapture(this.sql, true);
      }
      if (page.next) return { ok: true as const, done: false };
      stateSet(this.sql, "import", null);
      stateSet(this.sql, "base", JSON.stringify(page.as_of));
      this.consistentAt(until ?? page.as_of);
      this.see(page.as_of.epoch);
      this.transition({ on: "snapshot", epoch: page.as_of.epoch, primary: from });
      this.lastContact = this.now();
      return { ok: true as const, done: true };
    });
  }

  /**
   * A fuzzy snapshot holds rows newer than its `as_of`, so the replica's tables match its log only
   * once it has applied up to the exporter's tip at the last page. Until then it must not lead.
   */
  consistentAt(t: Tip): void {
    stateSet(this.sql, "consistent_at", this.tip().seq >= t.seq ? null : JSON.stringify(t));
  }

  /**
   * False when a fuzzy import can no longer become consistent: the log it continues forked (a force)
   * before reaching the exporter's tip at the last page, so the imported rows hold changes this
   * history never had.
   */
  consistentSoFar(): boolean {
    const c = stateGet(this.sql, "consistent_at");
    if (!c) return true;
    const at = JSON.parse(c) as Tip;
    const forked = this.sql
      .exec<{ body: string | null }>("SELECT (SELECT body FROM epochs WHERE epochs.epoch = repl_log.epoch) AS body FROM repl_log WHERE kind = 'epoch'")
      .toArray()
      .some((r) => {
        const f = r.body ? (JSON.parse(r.body) as EpochEntryBody).forced_from : null;
        return f !== null && f.seq < at.seq;
      });
    if (forked) return false;
    if (this.tip().seq < at.seq) return true;
    return this.tipAt(at.seq)?.sha === at.sha;
  }

  /** Back to fresh: every captured row and the log go; the next ship or tick re-snapshots. */
  forget(): void {
    setCapture(this.sql, false);
    try {
      wipeTables(this.sql, [...this.captured().values()]);
      this.sql.exec("DELETE FROM repl_log");
      for (const k of ["base", "consistent_at", "import"]) stateSet(this.sql, k, null);
      stateSet(this.sql, "role", JSON.stringify({ role: "fresh" }));
    } finally {
      setCapture(this.sql, true);
    }
  }

  /** What an object holds for another set goes: its rows, log, role, `seen`, parked entries and peers. */
  private leaveSet(): void {
    this.forget();
    this.sql.exec("DELETE FROM repl_quarantine");
    for (const k of ["role", "seen", "assumed", "handoff_go"]) stateSet(this.sql, k, null);
    this.peers.clear();
    this.primaryHead = null;
    this.primaryView = null;
  }

  consistent(): boolean {
    const c = stateGet(this.sql, "consistent_at");
    if (!c) return true;
    if (this.tip().seq < (JSON.parse(c) as Tip).seq || !this.consistentSoFar()) return false;
    stateSet(this.sql, "consistent_at", null);
    return true;
  }

  digest(): DigestReply {
    return { tip: this.tip(), tables: digestTables(this.sql, [...this.captured().values()]) };
  }

  /** Push hand-off, target side: the draining primary shipped its tip and asks us to take over. */
  assume(from: CpId, at: Tip): HandoffReply {
    return this.store.tx((): HandoffReply => {
      const r = this.role();
      const done = JSON.parse(stateGet(this.sql, "assumed") ?? "null") as { from: CpId; at: Tip; epoch: Epoch } | null;
      if (r?.role === "primary" && done && done.from === from && sameTip(done.at, at) && done.epoch === r.epoch) return { ok: true, epoch: r.epoch };
      if (r?.role !== "replica" || r.primary !== from) return { ok: false, reason: r?.role === "primary" ? "stale_epoch" : "not_draining", tip: this.tip() };
      if (!sameTip(this.tip(), at)) return { ok: false, reason: "tip_moved", tip: this.tip() };
      this.consistentAt(at);
      const epoch = this.promote("handoff", null);
      if (epoch === null) return { ok: false, reason: "not_draining", tip: this.tip() };
      stateSet(this.sql, "assumed", JSON.stringify({ from, at, epoch }));
      return { ok: true, epoch };
    });
  }

  /** Pull hand-off, source side: the target pulled our tip and takes over. */
  release(from: CpId, at: Tip): HandoffReply {
    return this.store.tx((): HandoffReply => {
      const r = this.role();
      if (r?.role === "replica" && r.primary === from && sameTip(this.tip(), at)) return { ok: true, epoch: r.epoch };
      if (r?.role !== "draining" || r.target !== from) return { ok: false, reason: "not_draining", tip: this.tip() };
      if (!sameTip(this.tip(), at) || this.busy()) return { ok: false, reason: "tip_moved", tip: this.tip() };
      this.transition({ on: "handed", primary: from });
      return { ok: true, epoch: r.epoch };
    });
  }

  /** True when a command with this method and key is already in the replicated history. */
  hasCmd(cmd: ResendCmd): boolean {
    return (
      this.sql
        .exec(
          "SELECT 1 FROM repl_log, json_each(repl_log.cmds) AS c WHERE json_extract(c.value, '$.method') = ? AND json_extract(c.value, '$.key') = ? LIMIT 1",
          cmd.method,
          cmd.key,
        )
        .toArray().length > 0
    );
  }

  // ---------- deposed ----------

  /**
   * Park-and-resend, step one: every local entry after `seq` goes to `repl_quarantine`. Entries with
   * no command are derived state and the new primary re-derives them; non-resendable commands are
   * listed for the human. Over-parking is safe: a resend whose key is already present lands once.
   */
  park(seq: number): void {
    const now = iso(this.now());
    for (const e of entriesAfter(this.sql, seq, 1 << 30, Number.MAX_SAFE_INTEGER)) {
      const cmd = e.cmds[0];
      const outcome = !cmd ? "derived" : ackReplicated(this.cls, cmd) ? "unacked" : null;
      this.sql.exec(
        "INSERT INTO repl_quarantine(seq, epoch, entry, parked_at, resent_at, outcome) VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT(seq, epoch) DO NOTHING",
        e.seq,
        e.epoch,
        JSON.stringify({ seq: e.seq, epoch: e.epoch, cmds: e.cmds }),
        now,
        outcome,
      );
    }
  }

  /** Parked commands still to re-send, in log order. */
  parked(): { seq: number; epoch: Epoch; cmd: ResendCmd }[] {
    return this.sql
      .exec<{ seq: number; epoch: number; entry: string }>("SELECT seq, epoch, entry FROM repl_quarantine WHERE outcome IS NULL ORDER BY epoch, seq")
      .toArray()
      .map((r) => ({ seq: r.seq, epoch: r.epoch as Epoch, cmd: (JSON.parse(r.entry) as { cmds: ResendCmd[] }).cmds[0]! }));
  }

  markResent(seq: number, epoch: Epoch, outcome: string): void {
    this.sql.exec("UPDATE repl_quarantine SET resent_at = ?, outcome = ? WHERE seq = ? AND epoch = ?", iso(this.now()), outcome, seq, epoch);
  }

  notResendable(): { method: string; key: string }[] {
    return this.sql
      .exec<{ entry: string }>("SELECT entry FROM repl_quarantine WHERE json_type(entry, '$.cmds[0].resend') IS NOT NULL ORDER BY epoch, seq")
      .toArray()
      .map((r) => (JSON.parse(r.entry) as { cmds: ResendCmd[] }).cmds[0]!)
      .map((c) => ({ method: c.method, key: c.key }));
  }

  // ---------- peers ----------

  peer(cp: CpId): Peer {
    let p = this.peers.get(cp);
    if (!p) this.peers.set(cp, (p = { acked: null, lastOkAt: null, lastError: null }));
    return p;
  }

  /** Records that `cp` holds our log up to `t`, and wakes `commitReplicated` waiters it satisfies. */
  acked(cp: CpId, t: Tip): void {
    const p = this.peer(cp);
    p.acked = t;
    p.lastOkAt = this.now();
    p.lastError = null;
    this.waiters = this.waiters.filter((w) => {
      if (w.cp !== cp || w.seq > t.seq) return true;
      w.resolve();
      return false;
    });
  }

  /** Resolves when `cp` acks `seq`, false after `ms`. */
  waitAcked(cp: CpId, seq: number, ms: number): Promise<boolean> {
    if ((this.peer(cp).acked?.seq ?? -1) >= seq) return Promise.resolve(true);
    return new Promise((resolve) => {
      const w = { cp, seq, resolve: () => resolve(true) };
      this.waiters.push(w);
      setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        resolve(false);
      }, ms);
    });
  }

  /** Our tip at `seq`, for working out what a peer that answered `mismatch` still shares with us. */
  tipAt(seq: number): Tip | null {
    return tipAt(this.sql, seq);
  }

  entriesAfter(seq: number): ReplEntry[] {
    return entriesAfter(this.sql, seq, SHIP_MAX_ENTRIES, SHIP_MAX_BYTES);
  }

  entryAt(seq: number): ReplEntry | null {
    return entryAt(this.sql, seq);
  }

  /** Forgets the log and every captured row: a deposed object's state before its re-snapshot. */
  reset(): void {
    this.store.tx(() => {
      setCapture(this.sql, false);
      try {
        wipeTables(this.sql, [...this.captured().values()]);
        this.sql.exec("DELETE FROM repl_log");
        stateSet(this.sql, "base", null);
      } finally {
        setCapture(this.sql, true);
      }
    });
  }

  static readonly GENESIS: Tip = { seq: 0, epoch: 0 as Epoch, sha: GENESIS_SHA };
}
