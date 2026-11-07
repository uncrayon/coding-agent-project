// The replication hooks every replicated DO calls (docs/M4-PLAN.md §5 U3). The coordinator fixed
// the signatures; the bodies delegate to the object engine (object.ts) and its loops (transport.ts).
import type { CpId, ReplClass, ResendCmd, RoleName } from "@alethio/protocol";
import { createHash } from "node:crypto";
import { config, node, type Env } from "../env.ts";
import { fail, migrate, type Failure } from "../util.ts";
import { dropCapture, installCapture } from "./capture.ts";
import { ON_PROMOTED } from "./classes.ts";
import { ReplObject } from "./object.ts";
import { Orchestrator, USER_TABLES } from "./orchestrate.ts";
import { outbound } from "./outbound.ts";
import { stubOf } from "./routes.ts";
import { Replicator } from "./transport.ts";

/** A write committed here whose sync replica did not confirm it in time: it may or may not survive a force-promote. */
export const UNKNOWN_OUTCOME: Failure = fail(503, { error: "unknown_outcome" }, { "retry-after": "1" });

/** Thrown by a method whose errors are exceptions when its deployment cannot take writes. */
export class ReadOnlyError extends Error {
  readonly failure: Failure;
  constructor(failure: Failure) {
    super(`read only: ${failure.error.error}`);
    this.failure = failure;
  }
}

/** A resendable public RPC: its arguments and idempotency key ride in the entry's `cmds`. */
/**
 * A resendable RPC. Entries are hashed as JCS, which has no floats and no unsafe integers, but a
 * command's arguments can carry either (an event's usage, a harness's raw output): such numbers are
 * stored as `{"$num": "<text>"}` and `resendArgs` turns them back.
 */
export const resend = (method: string, args: unknown, key: string): ResendCmd => ({ method, args: JSON.parse(JSON.stringify(args ?? null), (_k, v) => (typeof v === "number" && !Number.isSafeInteger(v) ? { $num: String(v) } : v)), key });

/** A non-resendable RPC (secrets or bulk): only the SHA-256 of its arguments is stored. */
export const sealed = (method: string, key: string, args: unknown): ResendCmd => ({
  method,
  key,
  args_sha256: createHash("sha256").update(JSON.stringify(args ?? null)).digest("hex"),
  resend: false,
});

/** Tables every replicated DO has (§1.3); none of them is captured except `epochs`. */
export const REPL_TABLES = [
  `CREATE TABLE IF NOT EXISTS repl_log(seq INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, ts TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('changes','epoch')), cmds TEXT NOT NULL, changes TEXT NOT NULL, sha TEXT NOT NULL)`,
  "CREATE TABLE IF NOT EXISTS repl_pending(id INTEGER PRIMARY KEY, t TEXT NOT NULL, op TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS repl_state(key TEXT PRIMARY KEY, value TEXT)",
  `CREATE TABLE IF NOT EXISTS repl_quarantine(seq INTEGER, epoch INTEGER, entry TEXT, parked_at TEXT, resent_at TEXT, outcome TEXT,
     PRIMARY KEY (seq, epoch))`,
  "CREATE TABLE IF NOT EXISTS local_meta(key TEXT PRIMARY KEY, value TEXT)",
  "CREATE TABLE IF NOT EXISTS epochs(epoch INTEGER PRIMARY KEY, body TEXT)",
];

/**
 * `migrate()` plus the replication tables, then capture over every captured table. The tables come
 * first so a class's own migration step can move deployment-local keys into `local_meta`.
 */
/** What each object migrated with, so a wipe can bring its emptied storage back to the current schema. */
const migrations = new WeakMap<SqlStorage, { steps: string[][]; cls: ReplClass }>();

export function migrateReplicated(sql: SqlStorage, steps: string[][], cls: ReplClass): void {
  migrations.set(sql, { steps, cls });
  for (const stmt of REPL_TABLES) sql.exec(stmt);
  if (cls === "UserDO") {
    for (const stmt of USER_TABLES) sql.exec(stmt);
    if (!sql.exec("SELECT 1 FROM pragma_table_info('repl_progress') WHERE name = 'conf'").toArray().length) sql.exec("ALTER TABLE repl_progress ADD COLUMN conf TEXT");
  }
  sql.exec("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)");
  // A migration step that drops or renames a column fails while a trigger names it.
  if (behind(sql, steps.length)) dropCapture(sql);
  migrate(sql, steps);
  installCapture(sql, cls);
}

function behind(sql: SqlStorage, latest: number): boolean {
  const v = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").toArray()[0]?.value;
  return v === undefined || Number(v) < latest;
}

/**
 * Per-key alarm times on the one platform alarm. `own` is stored in `local_meta`; `repl` lives in
 * memory, because a replica ticks every second and a stored time would cost two rows written per
 * tick on Cloudflare. A lost `repl` time is harmless: the replication alarm runs whenever any alarm
 * fires and re-arms itself.
 */
export class Alarms {
  private ctx: DurableObjectState;
  private replAt: number | null = null;
  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
  }

  private own(): number | null {
    const v = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM local_meta WHERE key = 'alarm.own'").toArray()[0]?.value;
    return v === undefined ? null : Number(v);
  }

  /** True once this object set any alarm key under M4 code; an earlier platform alarm is M3's own. */
  private keyed(): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM local_meta WHERE key = 'alarm.keyed'").toArray().length > 0;
  }

  private arm(): void {
    const next = Math.min(this.own() ?? Infinity, this.replAt ?? Infinity);
    void (Number.isFinite(next) ? this.ctx.storage.setAlarm(next) : this.ctx.storage.deleteAlarm());
  }

  /** When `key` is due; null when it is not set. */
  at(key: "own" | "repl"): number | null {
    return key === "own" ? this.own() : this.replAt;
  }

  set(key: "own" | "repl", at: number | null): void {
    if (!this.keyed()) this.ctx.storage.sql.exec("INSERT INTO local_meta(key, value) VALUES ('alarm.keyed', '1') ON CONFLICT(key) DO NOTHING");
    if (key === "repl") {
      if (at !== null && this.replAt !== null && this.replAt <= at) return;
      this.replAt = at;
    } else {
      if (at === null) this.ctx.storage.sql.exec("DELETE FROM local_meta WHERE key = 'alarm.own'");
      else this.ctx.storage.sql.exec("INSERT INTO local_meta(key, value) VALUES ('alarm.own', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(at));
    }
    this.arm();
  }

  /** The keys due at `now`, cleared; the platform alarm is re-armed for the rest. `repl` runs on every alarm. */
  due(now: number): ("own" | "repl")[] {
    const own = this.own();
    const out: ("own" | "repl")[] = [];
    if ((own !== null && own <= now) || (own === null && !this.keyed())) {
      out.push("own");
      if (own !== null) this.ctx.storage.sql.exec("DELETE FROM local_meta WHERE key = 'alarm.own'");
    }
    this.replAt = null;
    out.push("repl");
    this.arm();
    return out;
  }
}

export class Repl {
  readonly cls: ReplClass;
  readonly obj: ReplObject;
  readonly net: Replicator;

  constructor(ctx: DurableObjectState, env: Env, cls: ReplClass, alarms: Alarms) {
    this.cls = cls;
    const cfg = config(env);
    const self = cfg.cp ? { cp: cfg.cp.id as CpId, index: cfg.cp.index, url: cfg.cp.url } : null;
    this.obj = new ReplObject({ sql: ctx.storage.sql, tx: (fn) => ctx.storage.transactionSync(fn) }, cls, self);
    this.obj.onPromoted = (mode, previous) => {
      if (mode === "handoff") this.orch?.afterHandoff(previous);
      const p = ON_PROMOTED[cls];
      for (const q of p.sql) {
        const table = q.match(/^UPDATE (\w+)/)?.[1];
        if (!table || !ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length) continue;
        try {
          ctx.storage.sql.exec(q);
        } catch (e) {
          console.warn(`onPromoted ${cls}: ${String(e)}`);
        }
      }
      if (p.ownAlarm) alarms.set("own", Date.now());
    };
    if (cls === "UserDO") {
      // Every node linked here learns where the user's control plane went (§1.2 fence, §1.10).
      this.obj.onDemoted = (to, deposed) => {
        const nodes = ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'nodes'").toArray().length
          ? ctx.storage.sql.exec<{ node: string }>("SELECT node FROM nodes").toArray()
          : [];
        let url: string | undefined;
        try {
          url = ctx.storage.sql.exec<{ url: string }>("SELECT url FROM deployments WHERE cp = ?", to).toArray()[0]?.url;
        } catch {
          url = undefined;
        }
        for (const n of nodes) void node(env, n.node).moved(to, deposed ? "force" : "handoff", url).catch((e: unknown) => console.warn(`moved ${n.node}: ${String(e)}`));
      };
    }
    this.ctx = ctx;
    this.net = new Replicator(this.obj, outbound(env), {
      env,
      tickMs: cfg.replTickMs,
      secret: cfg.replSecret,
      schedule: (at) => alarms.set("repl", at),
      report: async (state, head, conf) => {
        const body = { name: state.name, class: cls, state, head, conf };
        if (this.orch) this.orch.progress(body as never);
        else if (self) await stubOf(env, "UserDO", "user:default").replRpc("progress", { name: "user:default", body });
      },
    });
    this.orch = cls === "UserDO" && self ? new Orchestrator(this.net, env, outbound(env), cfg.forceAfterMs) : null;
  }

  private ctx: DurableObjectState;
  /** UserDO only: the user-wide operations (orchestrate.ts). */
  readonly orch: Orchestrator | null;

  /** Null when this deployment takes writes; otherwise 409 read_only or 503 draining. */
  writable(): Failure | null {
    const r = this.obj.writable();
    return r ? (r.error.error === "draining" ? fail(503, r.error, { "retry-after": "1" }) : fail(r.status, r.error)) : null;
  }

  /** This object's role on this deployment. */
  role(): RoleName {
    return this.obj.view().role;
  }

  /** Cuts `repl_pending` into log entries in the caller's transaction and schedules shipping. */
  commit(cmd: ResendCmd | null): void {
    if (this.obj.commit(cmd).length) this.net.kick();
  }

  /**
   * `ack=replicated` (§3.1): after `commit`, waits until the sync replica holds this object's tip.
   * "unknown" after `timeoutMs`, or when this deployment stopped leading meanwhile; the caller then
   * answers `UNKNOWN_OUTCOME` and its client retries with the same key.
   */
  settle(timeoutMs = 5000): Promise<"replicated" | "unknown"> {
    return this.net.replicated(this.obj.tip().seq, timeoutMs);
  }

  /** The `repl` alarm: ship, pull, report progress. */
  async onAlarm(): Promise<void> {
    await this.net.tick();
    if (this.orch && (await this.orch.step())) this.net.opts.schedule(Date.now() + this.net.opts.tickMs);
  }

  /** `POST /repl/:class/:name/<op>`, and the local control ops. */
  async rpc(op: string, msg: unknown): Promise<unknown> {
    if (op === "wipe") {
      await this.ctx.storage.deleteAlarm();
      await (this.ctx.storage as DurableObjectStorage & { deleteAll(): Promise<void> }).deleteAll();
      // Until the reset below lands, this instance keeps serving: it must find its tables, empty.
      const m = migrations.get(this.ctx.storage.sql);
      if (m) migrateReplicated(this.ctx.storage.sql, m.steps, m.cls);
      // The instance still holds the old tables' state; reset it so the next request migrates afresh.
      const abort = (this.ctx as DurableObjectState & { abort?: (reason?: string) => void }).abort;
      // Late enough that this reply reaches the caller first; until then the re-migrated tables serve.
      if (abort) setTimeout(() => abort.call(this.ctx, "wiped"), 2000);
      return { ok: true };
    }
    if (op === "handoff_target") {
      const v = this.obj.primaryView;
      return this.obj.view().role === "replica" && v?.role === "draining" && v.target === this.obj.self?.cp;
    }
    if (this.orch) {
      const out = await this.orch.rpc(op, ((msg as { body?: unknown } | null)?.body ?? {}) as Record<string, unknown>);
      if (out !== undefined) {
        if (["handoff_all", "force_all", "join", "replicate", "cancel_all"].includes(op)) this.net.opts.schedule(Date.now());
        return out;
      }
    }
    return this.net.rpc(op, msg);
  }
}
