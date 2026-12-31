// SwarmDO `swarm:<root ulid>` (M3 §8.4): the one writer of a tree's coordination state. Native
// tool calls arrive from NodeDO as `coord`; spend, turns and results arrive from each SessionDO as
// `progress`. Every event it causes goes into its own outbox in the same transaction as the state
// change, and is then appended to the SessionDOs (idempotent by eid), so a crash between the two
// loses nothing. Limits are enforced here, never trusted to a harness.
import type {
  A2aName,
  A2aTaskState,
  Actor,
  AgentName,
  AgentSetup,
  ApiHelpers,
  AgentStatus,
  ApprovalFloor,
  Budget,
  BudgetRefusal,
  GatewayModel,
  BudgetLease,
  LeaseAmount,
  ModelSource,
  CloseReason,
  CoordReply,
  DeviceId,
  Effort,
  ForkRef,
  HarnessId,
  NodeAllow,
  NodeId,
  OnOffline,
  Party,
  RepoRef,
  PlacementPayload,
  PromptOrigin,
  RegistryItem,
  RegistrySnapshot,
  SessionId,
  SessionState,
  SessionLimits,
  ToolRule,
  TreeAgent,
  TreeLimits,
  TreeView,
  TurnResult,
  WorkspaceMode,
} from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import type { BoardWrite } from "./board-do.ts";
import { board, config, node, session, topic, user, type Env } from "./env.ts";
import { forbiddenByPolicy, loginOf } from "./logins.ts";
import { apiRefusal, needOf, place, refusal, type Need } from "./placement.ts";
import { capReached, enforces, exceeds, room, type Capped, type Dim, type Spent } from "./limits.ts";
import { briefMd, briefBody, digest, firstPrompt, notices, partyName, sendBackPrompt, wakePrompt, BYTES_PER_TOKEN, type DigestMessage, type DigestPing } from "./render.ts";
import type { CpDraft, InitArgs } from "./session-do.ts";
import { ArgError, isTool, nativeTools, parseArgs, type ArgsOf, type Criterion, type NativeServer, type ToolName } from "./tools.ts";
import { ackReplicated } from "./repl/classes.ts";
import { Alarms, ReadOnlyError, Repl, migrateReplicated, resend } from "./repl/hooks.ts";
import { iso, Meta, sha256Hex, ulid } from "./util.ts";
import { communication, response, type CommInput } from "./validate.ts";

const SCHEMA = [
  [
    "CREATE TABLE log(seq INTEGER PRIMARY KEY, ts TEXT, op TEXT, payload TEXT)",
    `CREATE TABLE agents(name TEXT PRIMARY KEY, session TEXT UNIQUE, parent TEXT, depth INTEGER, harness TEXT, model TEXT,
       effort TEXT, profile TEXT, workspace TEXT, owner TEXT, budget TEXT, criteria TEXT, roster TEXT, deny TEXT,
       state TEXT NOT NULL DEFAULT 'queued', turn INTEGER NOT NULL DEFAULT 0, created_at INTEGER, started_at INTEGER,
       last_progress_at INTEGER, stop_reason TEXT, tokens INTEGER NOT NULL DEFAULT 0, nanousd INTEGER NOT NULL DEFAULT 0,
       sub_tokens INTEGER NOT NULL DEFAULT 0, sub_nanousd INTEGER NOT NULL DEFAULT 0, charged_seq INTEGER NOT NULL DEFAULT 0,
       send_backs INTEGER NOT NULL DEFAULT 0, verdict TEXT, result TEXT, killing INTEGER NOT NULL DEFAULT 0, closing INTEGER NOT NULL DEFAULT 0,
       pending_approvals INTEGER NOT NULL DEFAULT 0, stuck_since INTEGER, native_subagents INTEGER NOT NULL DEFAULT 0,
       writes_turn INTEGER NOT NULL DEFAULT 0, writes INTEGER NOT NULL DEFAULT 0)`,
    "CREATE TABLE calls(call TEXT PRIMARY KEY, session TEXT, reply TEXT)",
    "CREATE TABLE waits(waiter TEXT, target TEXT, kind TEXT, since INTEGER, PRIMARY KEY (waiter, target))",
    "CREATE TABLE blocked(waiter TEXT, target TEXT, until INTEGER, PRIMARY KEY (waiter, target))",
    `CREATE TABLE messages(id TEXT PRIMARY KEY, n INTEGER, sender TEXT, from_party TEXT, target TEXT, kind TEXT, text TEXT,
       files TEXT, data TEXT, label TEXT, created_at INTEGER, expires_at INTEGER, read_at INTEGER, causation TEXT)`,
    "CREATE TABLE pairs(a TEXT, b TEXT, rounds INTEGER, recent TEXT, PRIMARY KEY (a, b))",
    "CREATE TABLE pings(id INTEGER PRIMARY KEY, target TEXT, from_party TEXT, note TEXT, reason TEXT, rest TEXT, delivered INTEGER NOT NULL DEFAULT 0, created_at INTEGER)",
    "CREATE TABLE peer_pings(sender TEXT, target TEXT, at INTEGER, PRIMARY KEY (sender, target))",
    "CREATE TABLE outbox(id INTEGER PRIMARY KEY, session TEXT, kind TEXT, body TEXT)",
  ],
  // M4: each agent's machine and workspace (§1.6); null in an M3 row (the tree's node, a node-bound workspace).
  ["ALTER TABLE agents ADD COLUMN node TEXT", "ALTER TABLE agents ADD COLUMN repo TEXT"],
  [
    // M4 carry-over d: the outbound A2A calls a reply may answer, once each.
    "CREATE TABLE a2a_out(id TEXT PRIMARY KEY, session TEXT NOT NULL, agent TEXT NOT NULL, replied INTEGER NOT NULL DEFAULT 0)",
    // M4 carry-over f: each node's lease of the tree's budget (§1.13). Totals over the tree's life.
    `CREATE TABLE leases(node TEXT PRIMARY KEY, granted_tokens INTEGER NOT NULL DEFAULT 0, granted_nanousd INTEGER NOT NULL DEFAULT 0,
       returned_tokens INTEGER NOT NULL DEFAULT 0, returned_nanousd INTEGER NOT NULL DEFAULT 0,
       spent_tokens INTEGER NOT NULL DEFAULT 0, spent_nanousd INTEGER NOT NULL DEFAULT 0)`,
  ],
  // M5.1: a root that stays open between turns until the person stops it or a limit ends it (docs/M5.1-PLAN.md §1.3).
  ["ALTER TABLE agents ADD COLUMN conversation INTEGER NOT NULL DEFAULT 0"],
  ["ALTER TABLE agents ADD COLUMN source TEXT"],
  ["ALTER TABLE agents ADD COLUMN session_limits TEXT"],
  ["ALTER TABLE agents ADD COLUMN budget_refusal TEXT"],
  // What came of a repo-backed child's work, and whether its parent has been told (REMOTE-MACHINES-PLAN §1.1):
  // returned 0 = not yet, 1 = the final outcome, 2 = that its machine has not confirmed the end.
  [
    "ALTER TABLE agents ADD COLUMN work TEXT",
    "ALTER TABLE agents ADD COLUMN returned INTEGER NOT NULL DEFAULT 0",
    // What an already judged child's machine said was never folded. One still closing is heard out.
    `UPDATE agents SET work = '{"commit":null,"pushed":false,"reason":null,"unrecorded":true}' WHERE verdict IS NOT NULL`,
    "UPDATE agents SET returned = 1 WHERE verdict IS NOT NULL AND state IN ('done', 'failed', 'cancelled')",
  ],
  // The engine's prompt not yet seen as a turn: the turn it starts, when it was sent, and its payload.
  ["ALTER TABLE agents ADD COLUMN prompted INTEGER NOT NULL DEFAULT 0", "ALTER TABLE agents ADD COLUMN prompted_at INTEGER", "ALTER TABLE agents ADD COLUMN prompt TEXT"],
];

const TERMINAL = new Set(["done", "failed", "cancelled"]);
/** The work line's words for the `node_removed` status detail. */
const MACHINE_REMOVED = "its machine was removed from Alethio";
const WAIT_CEILING_MS = 25_000;
const DEADLOCK_COOLDOWN_MS = 60_000;
const START_TIMEOUT_MS = 120_000;
/** How long after a close a silent machine has before the parent is told its work is unconfirmed. */
const RETURN_TIMEOUT_MS = 120_000;
const ALARM_EVERY_MS = 5_000;
const WRITES_PER_TURN = 32;
const PEER_PING_GAP_MS = 60_000;
const TTL_DEFAULT_S = 3600;
const CONTEXT_FALLBACK_TOKENS = 128_000;
/** Ops whose reply is stored by call id, so a resent frame never acts twice (§1.6). */
const READS = new Set<ToolName>(["agents__catalog", "agents__wait", "agents__inbox", "agents__status", "board__list"]);

export interface TreeInit {
  root: SessionId;
  node: NodeId;
  harness: HarnessId;
  model: string;
  effort: Effort | null;
  limits: TreeLimits;
  floor: ApprovalFloor;
  registry: RegistrySnapshot;
  origin: "human" | "a2a";
  endpoint: A2aName | null;
  servers: NativeServer[];
  device: DeviceId;
  /** The gateway profile's context window for the root's model, for the digest budget. */
  context_window: number | null;
  /** M4: the root's workspace and the tree's machine allow-list (§1.6); absent in an M3 tree (the root's node only). */
  repo?: RepoRef;
  nodes?: NodeAllow;
  on_offline?: OnOffline;
  move_after_ms?: number;
  /** M5.1: the root is a conversation; absent before M5.1 (one turn). */
  conversation?: boolean;
  source?: ModelSource;
  api_helpers?: ApiHelpers;
}

type Row = {
  name: AgentName;
  session: SessionId;
  parent: AgentName | null;
  depth: number;
  harness: HarnessId;
  model: string;
  effort: Effort | null;
  profile: string | null;
  workspace: WorkspaceMode | null;
  owner: SessionId;
  budget: string;
  criteria: string;
  roster: string;
  deny: string;
  state: string;
  turn: number;
  created_at: number;
  started_at: number | null;
  last_progress_at: number | null;
  stop_reason: string | null;
  tokens: number;
  nanousd: number;
  sub_tokens: number;
  sub_nanousd: number;
  charged_seq: number;
  send_backs: number;
  verdict: string | null;
  result: string | null;
  killing: number;
  closing: number;
  pending_approvals: number;
  stuck_since: number | null;
  native_subagents: number;
  writes_turn: number;
  writes: number;
  node: NodeId | null;
  repo: string | null;
  conversation: number;
  source: string | null;
  session_limits: string | null;
  budget_refusal: string | null;
  work: string | null;
  returned: number;
  prompted: number;
  prompted_at: number | null;
  prompt: string | null;
};

type EnginePrompt = { text: string; origin: PromptOrigin; notices?: { pings: number[]; messages: string[] } };

/** `unrecorded`: judged before an upgrade, so silence from its machine proves nothing. */
type Work = { commit: string | null; pushed: boolean; reason: string | null; unrecorded?: true };

const branchOf = (session: SessionId) => `alethio/${session.slice("session:".length)}`;
const workOf = (a: Row): Work => (a.work ? (JSON.parse(a.work) as Work) : { commit: null, pushed: false, reason: null });

type MsgRow = { id: string; n: number; sender: string; from_party: string; target: string; kind: string; text: string; files: string; data: string | null; label: string | null; created_at: number; expires_at: number | null; read_at: number | null; causation: string | null };

type Out = { kind: "events"; drafts: CpDraft[] } | { kind: "create"; args: InitArgs } | { kind: "end_unstarted"; state: "cancelled" | "failed"; detail: string };

interface Waiter {
  agent: AgentName;
  kind: "wait" | "inbox";
  targets: AgentName[];
  since: string | null;
  call: string;
  resolve: (r: CoordReply) => void;
  timer: ReturnType<typeof setTimeout>;
}

type Reply = Omit<CoordReply, "text"> & { text: string };
const ok = (text: string, data: unknown = {}): Reply => ({ ok: true, code: null, text, data: data as never });
const err = (code: string, text: string, data: unknown = null): Reply => ({ ok: false, code, text, data: data as never });
const unknownOutcome = (what: string): Reply => err("unknown_outcome", `${what}: outcome unknown, the control plane's sync replica did not confirm it within 5 s; the hub retries this call`);

const agentParty = (a: Row): Party => ({ kind: "agent", name: a.name, session: a.session, harness: a.harness });
const SWARM: Party = { kind: "swarm" };

function taskState(a: Row): A2aTaskState {
  if (a.state === "queued" || a.state === "starting") return "submitted";
  if (a.state === "failed") return "failed";
  if (a.state === "cancelled") return "canceled";
  if (a.state === "done") return "completed";
  return "working";
}

export class SwarmDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private alarms: Alarms;
  private repl: Repl;
  private meta: Meta;
  private waiters = new Map<string, Waiter>();
  private flushing: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.alarms = new Alarms(ctx);
    this.repl = new Repl(ctx, env, "SwarmDO", this.alarms);
    this.meta = new Meta(this.sql);
    migrateReplicated(this.sql, SCHEMA, "SwarmDO");
  }

  // ---------- state helpers ----------

  private init_(): TreeInit | null {
    const raw = this.meta.get("tree");
    return raw ? (JSON.parse(raw) as TreeInit) : null;
  }

  private agent(name: string | null | undefined): Row | null {
    if (!name) return null;
    return this.sql.exec<Row>("SELECT * FROM agents WHERE name = ?", name).toArray()[0] ?? null;
  }

  private bySession(s: string): Row | null {
    return this.sql.exec<Row>("SELECT * FROM agents WHERE session = ?", s).toArray()[0] ?? null;
  }

  private all(): Row[] {
    return this.sql.exec<Row>("SELECT * FROM agents ORDER BY created_at, name").toArray();
  }

  private children(name: string): Row[] {
    return this.sql.exec<Row>("SELECT * FROM agents WHERE parent = ? ORDER BY created_at, name", name).toArray();
  }

  /** Self first, up to the root. */
  private chain(a: Row): Row[] {
    const out = [a];
    for (let p = this.agent(a.parent); p; p = this.agent(p.parent)) out.push(p);
    return out;
  }

  private isAncestor(anc: Row, of: Row): boolean {
    return this.chain(of).slice(1).some((x) => x.name === anc.name);
  }

  private subtree(a: Row): Row[] {
    const out: Row[] = [];
    const walk = (r: Row) => {
      for (const c of this.children(r.name)) walk(c);
      out.push(r);
    };
    walk(a);
    return out;
  }

  private terminal = (a: Row) => TERMINAL.has(a.state);
  /** A child in its own clone: its work reaches the parent only through the repo remote. */
  private returns = (a: Row) => a.parent !== null && a.repo !== null && (JSON.parse(a.repo) as RepoRef).provider === "remote";
  /** Finished for everything SwarmDO decides: a kill underway, a terminal state or a verdict; a repo-backed child instead of those two once its parent has been told. */
  private finished = (a: Row) => a.killing === 1 || (this.returns(a) ? a.returned !== 0 : this.terminal(a) || a.verdict !== null);
  private live = (a: Row) => !this.terminal(a) && a.killing === 0;

  private liveDescendants(a: Row): Row[] {
    return this.subtree(a).filter((x) => x.name !== a.name && !this.finished(x));
  }

  private source(a: Row): ModelSource {
    return a.source ? JSON.parse(a.source) as ModelSource : this.init_()?.source ?? { kind: "gateway" };
  }

  private fundingChain(a: Row): Capped[] {
    const subscription = this.source(a).kind === "login";
    return this.chain(a).map((r) => {
      const c = this.capped(r);
      return subscription ? { ...c, budget: { ...c.budget, nanousd: null } } : c;
    });
  }

  private capped(a: Row): Capped {
    const reported = a.parent === null ? this.sql.exec<{ nanousd: number }>(
      `SELECT coalesce(sum(amount), 0) AS nanousd FROM (
        SELECT node, max(amount) AS amount FROM (
          SELECT coalesce(node, ?) AS node, sum(nanousd) AS amount FROM agents GROUP BY coalesce(node, ?)
          UNION ALL SELECT node, spent_nanousd AS amount FROM leases
        ) GROUP BY node
      )`, this.init_()!.node, this.init_()!.node,
    ).one().nanousd : 0;
    return { budget: JSON.parse(a.budget) as Budget, subtree: { tokens: a.sub_tokens, nanousd: Math.max(a.sub_nanousd, reported), wall_ms: a.started_at ? Date.now() - a.started_at : 0 } };
  }

  private sessionLimits(a: Row): SessionLimits {
    if (a.session_limits) return JSON.parse(a.session_limits) as SessionLimits;
    if (a.parent !== null) return { tokens: null, nanousd: null };
    const budget = JSON.parse(a.budget) as Budget;
    return { tokens: budget.tokens, nanousd: loginOf(this.source(a)) ? null : budget.nanousd };
  }

  private spent(a: Row): Spent {
    return { tokens: a.tokens, nanousd: a.nanousd, wall_ms: a.started_at ? Date.now() - a.started_at : 0 };
  }

  private logOp(op: string, payload: unknown): number {
    this.sql.exec("INSERT INTO log(ts, op, payload) VALUES (?, ?, ?)", iso(), op, JSON.stringify(payload));
    return this.sql.exec<{ s: number }>("SELECT max(seq) AS s FROM log").one().s;
  }

  /** Queues control-plane events for `a`'s log; `tag` makes their eids unique and stable. */
  private emit(target: Row | SessionId, tag: string, items: { type: string; payload: unknown; actor?: Actor }[]): void {
    const s = typeof target === "string" ? target : target.session;
    if (!items.length) return;
    const drafts: CpDraft[] = items.map((it, i) => ({ rest: `sw/${tag}/${i}`, type: it.type, payload: it.payload, ...(it.actor ? { actor: it.actor } : {}) }));
    this.sql.exec("INSERT INTO outbox(session, kind, body) VALUES (?, 'events', ?)", s, JSON.stringify({ kind: "events", drafts } satisfies Out));
  }

  private queue(s: SessionId, out: Out): void {
    this.sql.exec("INSERT INTO outbox(session, kind, body) VALUES (?, ?, ?)", s, out.kind, JSON.stringify(out));
  }

  /** Delivers the outbox in order. A failure stops at that row; the alarm retries. */
  private flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      for (;;) {
        const row = this.sql.exec<{ id: number; session: SessionId; body: string }>("SELECT id, session, body FROM outbox ORDER BY id LIMIT 1").toArray()[0];
        if (!row) return;
        const out = JSON.parse(row.body) as Out;
        try {
          if (out.kind === "events") {
            // Held: another prompt got there first, so what this one carried is owed again.
            if (!(await session(this.env, row.session).appendCp(out.drafts))) this.unsend(this.bySession(row.session)!.name);
          }
          else if (out.kind === "create") await user(this.env).createChild(out.args);
          else await session(this.env, row.session).endUnstarted(out.state, out.detail);
        } catch (e) {
          console.log(`swarm outbox ${row.id} for ${row.session} failed: ${e}`);
          this.alarms.set("own", Date.now() + 1000);
          return;
        }
        this.sql.exec("DELETE FROM outbox WHERE id = ?", row.id);
      }
    });
    return this.flushing;
  }

  // ---------- tree creation ----------

  /** The setup of every session this tree starts: the native tools of the tree's servers. */
  static rootSetup(t: Pick<TreeInit, "root" | "limits" | "floor" | "servers" | "source">, deny: ToolRule[] = [], role: string | null = null, profile: string | null = null): AgentSetup {
    return {
      root: t.root,
      parent: null,
      name: "root" as AgentName,
      depth: 0,
      profile: profile as never,
      role,
      skills: null,
      brief_md: null,
      checks: [],
      limits: { tokens: t.limits.budget.tokens, nanousd: loginOf(t.source) ? null : t.limits.budget.nanousd },
      floor: t.floor,
      deny,
      tools: nativeTools(t.servers),
    };
  }

  /** Idempotent. The root agent row carries the tree's own budget. */
  async init(t: TreeInit): Promise<void> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      this.ctx.storage.transactionSync(() => {
        if (this.init_()) return;
        this.meta.set("tree", JSON.stringify(t));
        this.sql.exec(
          `INSERT INTO agents(name, session, parent, depth, harness, model, effort, profile, workspace, owner, budget, criteria, roster, deny, created_at, node, repo, conversation, session_limits)
           VALUES ('root', ?, NULL, 0, ?, ?, ?, NULL, NULL, ?, ?, '[]', '[]', '[]', ?, ?, ?, ?, ?)`,
          t.root,
          t.harness,
          t.model,
          t.effort,
          t.root,
          JSON.stringify(t.limits.budget),
          Date.now(),
          t.node,
          t.repo ? JSON.stringify(t.repo) : null,
          t.conversation ? 1 : 0,
          JSON.stringify(SwarmDO.rootSetup(t).limits),
        );
        this.logOp("tree", { root: t.root, limits: t.limits, floor: t.floor, origin: t.origin, ...(t.conversation ? { conversation: true } : {}) });
      });
      this.alarms.set("own", Date.now() + ALARM_EVERY_MS);
    } finally {
      this.repl.commit(null);
    }
  }

  // ---------- the coordination entry point ----------

  async coord(sessionId: SessionId, call: string, tool: string, rawArgs: unknown, fork: ForkRef | null = null): Promise<CoordReply> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    const cmd = resend("coord", { sessionId, call, tool, rawArgs, fork }, call);
    let reply: CoordReply;
    try {
      reply = await this.coordOnce(sessionId, call, tool, rawArgs, fork);
    } finally {
      this.repl.commit(cmd);
    }
    // The hub retries `unknown_outcome` with the same call id, and the stored reply answers it then.
    if (ackReplicated("SwarmDO", cmd) && reply.code !== "unknown_outcome" && (await this.repl.settle()) === "unknown") return unknownOutcome(tool);
    return reply;
  }

  private async coordOnce(sessionId: SessionId, call: string, tool: string, rawArgs: unknown, fork: ForkRef | null): Promise<CoordReply> {
    const me = this.bySession(sessionId);
    if (!me || !this.init_()) return err("not_found", "this session is not in this tree");
    if (!isTool(tool)) return err("invalid", `unknown native tool ${tool}`);
    const stored = this.sql.exec<{ reply: string }>("SELECT reply FROM calls WHERE call = ?", call).toArray()[0];
    if (stored) return JSON.parse(stored.reply) as CoordReply;
    if (me.killing || this.terminal(me)) return err("killed", "this agent is being stopped");
    if (tool !== "agents__wait" && tool !== "agents__inbox") this.sql.exec("DELETE FROM waits WHERE waiter = ?", me.name);
    let reply: Reply;
    try {
      const op = OPS[tool] as Op;
      reply = await op(this, me, call, parseArgs(tool, rawArgs) as never, fork);
    } catch (e) {
      if (!(e instanceof ArgError)) throw e;
      reply = err("invalid", e.message);
    }
    if (reply.code === "unknown_outcome") return reply;
    const fresh = this.bySession(sessionId)!;
    const head = this.noticesFor(fresh);
    const full: CoordReply = { ...reply, text: head + reply.text };
    if (!READS.has(tool)) this.sql.exec("INSERT OR IGNORE INTO calls VALUES (?, ?, ?)", call, sessionId, JSON.stringify(full));
    await this.flush();
    return full;
  }

  /** Undelivered pings for `a`, rendered for the head of its next tool result, and marked delivered. */
  private noticesFor(a: Row): string {
    const pings = this.sql.exec<{ id: number; from_party: string; note: string }>("SELECT id, from_party, note FROM pings WHERE target = ? AND delivered = 0 ORDER BY id", a.name).toArray();
    for (const p of pings) this.sql.exec("UPDATE pings SET delivered = 1 WHERE id = ?", p.id);
    const waiting = this.unread(a).length;
    return notices(pings.map((p) => ({ seq: p.id, from: JSON.parse(p.from_party) as Party, note: p.note })), waiting);
  }

  // ---------- spawn ----------

  async agentsCatalog(me: Row): Promise<Reply> {
    const t = this.init_()!;
    const rows = (await user(this.env).placementNodes()).filter((n) => (t.nodes ?? [t.node]) === "any" || (t.nodes ?? [t.node]).includes(n.node));
    const targets: (Partial<Pick<GatewayModel, "provider" | "display_name" | "upstream_model">> & { required_request_reserve_nanousd?: number | null; harness: HarnessId; model: string; funding: "api" | "openai_subscription"; source: ModelSource; node: NodeId; workspace_modes: WorkspaceMode[]; available: boolean; reason: string | null })[] = [];
    for (const n of rows) for (const h of n.caps?.harnesses ?? []) {
      if (!enforces(h.id, t.floor)) continue;
      for (const model of h.models) {
        const route = n.caps?.gateway.models.find((m) => m.id === model);
        const reserve = route?.required_request_reserve_nanousd ?? null;
        const remaining = room(this.chain(me).map((r) => this.capped(r))).nanousd;
        let reason = apiRefusal(n, h.id, model);
        if (!reason && !n.online) reason = "machine_offline";
        if (!reason && loginOf(t.source) && t.api_helpers?.kind !== "enabled") reason = "api_helpers_disabled";
        if (!reason && loginOf(t.source) && room(this.chain(me).map((r) => this.capped(r))).nanousd === 0) reason = "api_allowance_exhausted";
        if (!reason && loginOf(t.source) && this.chain(me).some((r) => r.parent !== null && this.source(r).kind === "gateway")) reason = "paid_delegation_not_allowed";
        if (!reason && loginOf(t.source) && t.api_helpers?.kind === "enabled" && reserve !== null && reserve > t.api_helpers.max_helper_nanousd) reason = "helper_budget_below_reservation";
        if (!reason && loginOf(t.source) && reserve !== null && remaining !== null && reserve > remaining) reason = "allowance_below_reservation";
        targets.push({ ...(route ? { provider: route.provider } : {}), display_name: route?.display_name ?? model, upstream_model: route?.upstream_model ?? model, required_request_reserve_nanousd: reserve, harness: h.id, model, funding: "api", source: { kind: "gateway" }, node: n.node, workspace_modes: loginOf(t.source) ? ["fork"] : ["fork", "share"], available: reason === null, reason });
      }
      for (const offer of h.logins ?? []) if (offer.provider === "openai") for (const model of offer.models) {
        const reason = !n.online ? "machine_offline" : forbiddenByPolicy({ kind: "login", provider: offer.provider }, h.id, config(this.env).loginsOff) ? "forbidden_by_policy" : offer.state !== "signed_in" ? offer.state : h.state !== "ready" ? "harness_not_ready" : null;
        targets.push({ harness: h.id, model, funding: "openai_subscription", source: { kind: "login", provider: "openai" }, node: n.node, workspace_modes: loginOf(t.source) ? ["fork"] : ["fork", "share"], available: reason === null, reason });
      }
    }
    const allowance = t.api_helpers?.kind === "enabled" ? { kind: "enabled", allowance_nanousd: t.limits.budget.nanousd, remaining_nanousd: room(this.chain(me).map((r) => this.capped(r))).nanousd, max_helper_nanousd: t.api_helpers.max_helper_nanousd } : { kind: "disabled" };
    return ok("Use these exact harness, model and funding values. Provider identifies the key required for that route; key availability on one provider does not describe another provider. required_request_reserve_nanousd is the conservative amount held before a request, not its expected charge. Never launch below that amount or raise the human-set ceiling. In a subscription task, API helpers need an explicit budget.nanousd within the human-set helper ceiling and remaining allowance, and cannot launch further paid helpers. Every helper in a subscription task must use workspace fork, a separate working copy.", { targets, api_helpers: allowance });
  }

  async spawn(me: Row, call: string, a: ArgsOf<"agents__spawn">, fork: ForkRef | null = null): Promise<Reply> {
    const t = this.init_()!;
    const profile = a.profile ? (t.registry.items.find((i) => i.kind === "profile" && i.name === a.profile) as Extract<RegistryItem, { kind: "profile" }> | undefined) : undefined;
    if (a.profile && !profile) return err("not_found", `no profile ${a.profile} in this tree's registry`);
    const harness = (a.harness ?? profile?.harness ?? null) as HarnessId | null;
    // OpenCode shows its agent the model under the provider name the node gives it, `alethio/`.
    const model = (a.model ?? profile?.model ?? null)?.replace(/^alethio\//, "") ?? null;
    if (!harness || !model) return err("invalid", "give harness and model, or a profile that names them");
    const source: ModelSource = a.funding === "api" ? { kind: "gateway" } : a.funding === "openai_subscription" ? { kind: "login", provider: "openai" } : this.source(me);
    const mixedApi = loginOf(t.source) !== null && source.kind === "gateway";
    const login = loginOf(source);
    if (mixedApi) {
      if (t.api_helpers?.kind !== "enabled") return err("not_allowed", "API helpers are disabled for this subscription task. Start a new task with an explicit API helper allowance; a saved key is not spending authorization.");
      if (this.chain(me).some((r) => r.parent !== null && this.source(r).kind === "gateway")) return err("not_allowed", "API helpers cannot delegate further paid helpers. Ask the subscription parent to launch a capped sibling.");
      if (!a.budget?.nanousd || !Number.isSafeInteger(a.budget.nanousd)) return err("invalid", "An API helper requires an explicit positive budget.nanousd. Call agents__catalog for this task's per-helper ceiling.");
      if (a.budget.nanousd > t.api_helpers.max_helper_nanousd) return err("limit", `API helper budget.nanousd exceeds the human-set per-helper limit ${t.api_helpers.max_helper_nanousd}`);
    }
    if (login && forbiddenByPolicy(login, harness, config(this.env).loginsOff)) return err("not_allowed", `This task's subscription is not enabled for ${harness}. API-key fallback is disabled; choose a supported helper or start a separate API-key task.`);
    if (loginOf(t.source) && a.workspace === "share") return err("not_allowed", "Use workspace fork. Helpers under subscription tasks require a separate working copy.");
    if (this.agent(a.name)) return err("invalid", `an agent named ${a.name} already exists in this tree`);
    if (a.workspace === "share" && a.brief.acceptance.some((c) => c.check?.kind === "file_exists" || c.check?.kind === "file_contains")) {
      return err("invalid", "file_* criteria need workspace fork: a share child has no worktree of its own");
    }
    for (const c of a.brief.acceptance) {
      if (c.check && c.check.kind !== "result_contains" && !c.check.path) return err("invalid", `criterion ${c.id}: ${c.check.kind} needs a path`);
      if (c.check && c.check.kind !== "file_exists" && !c.check.text?.trim()) return err("invalid", `criterion ${c.id}: ${c.check.kind} needs a non-blank text`);
    }
    const where = await this.placeChild(me, a, harness, model, source, mixedApi, fork);
    if ("ok" in where) return where;
    const status = await node(this.env, where.node).status();
    if (!status.capabilities?.features?.includes("agents")) return err("unavailable", `${where.name} does not run agent trees`);
    const models = status.capabilities?.harnesses.find((h) => h.id === harness)?.models ?? [];
    if (source.kind === "gateway" && models.length && !models.includes(model)) return err("invalid", `${where.name} has no model ${model} for ${harness}; its models are ${models.join(", ")}`);
    if (!enforces(harness, t.floor)) return err("not_allowed", `${harness} cannot enforce this tree's approval floor ${t.floor}; a child is never more permissive than its tree`);
    const refuse = async (limit: string, spent: number, cap: number, text: string) => {
      this.emit(me, `refuse/${call}`, [{ type: "swarm", payload: { kind: "limit", limit, scope: me.session, spent, cap, action: "refused" } }]);
      return err("limit", text, { limit });
    };
    if (me.depth + 1 > t.limits.max_depth) return refuse("depth", me.depth + 1, t.limits.max_depth, `depth ${me.depth + 1} is over the tree's max_depth ${t.limits.max_depth}`);
    const fan = this.children(me.name).length;
    if (fan >= t.limits.max_fanout) return refuse("fanout", fan, t.limits.max_fanout, `you already have ${fan} children, the max_fanout`);
    const count = this.all().length;
    if (count >= t.limits.max_agents) return refuse("agents", count, t.limits.max_agents, `the tree has ${count} agents, the max_agents`);
    const liveOnNode = this.all().filter((x) => !this.terminal(x) && (x.node ?? t.node) === where.node).length;
    const nodeCap = status.capabilities?.max_live_sessions ?? 12;
    if (liveOnNode >= nodeCap) return refuse("node_sessions", liveOnNode, nodeCap, "the node runs as many sessions as it allows");
    const want: Budget = a.budget ? { tokens: a.budget.tokens, nanousd: a.budget.nanousd, wall_ms: a.budget.wall_ms } : (profile?.budget ?? { tokens: null, nanousd: null, wall_ms: null });
    const have = room(mixedApi ? this.chain(me).map((x) => this.capped(x)) : this.fundingChain(me));
    const over = exceeds(want, have);
    if (over) return refuse(over, want[over]!, have[over]!, `budget.${over} ${want[over]} is over your remaining room ${have[over]}`);
    if (mixedApi) {
      const route = status.capabilities?.gateway.models.find((m) => m.id === model);
      const reserve = route?.required_request_reserve_nanousd;
      if (!route || reserve === undefined || !Number.isSafeInteger(reserve) || reserve <= 0) return err("unavailable", "The selected machine does not advertise a safe request reserve. Update it before launching an API helper.", { reason: "request_reserve_unavailable", model, provider: route?.provider ?? null });
      const cap = want.nanousd!;
      if (cap < reserve) return err("limit", `${route.display_name ?? model} through ${route.provider} requires a $${(reserve / 1e9).toFixed(6)} request reserve, but this helper was assigned $${(cap / 1e9).toFixed(2)}. No helper was created and no API request was sent. Choose a sufficient budget only within the human-set helper ceiling; otherwise ask the user to change that ceiling or use an available subscription helper.`, {
        reason: "helper_budget_below_reservation", provider: route.provider, model, required_request_reserve_nanousd: reserve, requested_budget_nanousd: cap, max_helper_nanousd: t.api_helpers?.kind === "enabled" ? t.api_helpers.max_helper_nanousd : null, remaining_allowance_nanousd: have.nanousd,
      });
    }
    const contracts = a.brief.contracts?.length ? await board(this.env, t.root).contractVersions(a.brief.contracts) : [];
    if (contracts === null) return err("invalid", "a contract named in the brief is not on the board");

    const child = `session:${ulid()}` as SessionId;
    const owner = a.workspace === "share" ? me.owner : child;
    const briefCtx = {
      child,
      name: a.name as AgentName,
      parent: { name: me.name, harness: me.harness, session: me.session },
      brief: a.brief,
      budget: want,
      contracts,
      file: a.workspace === "share" ? "<your session home>/.agent/brief.md" : ".agent/brief.md",
      branch: a.workspace === "fork" ? branchOf(child) : null,
    };
    const sha = await sha256Hex(briefBody(briefCtx));
    const brief_md = briefMd(briefCtx, sha);
    const deny = [...(profile?.tool_rules ?? []), ...(JSON.parse(me.deny) as ToolRule[])];
    const limits = room([{ budget: want, subtree: { tokens: 0, nanousd: 0, wall_ms: 0 } }, ...this.chain(me).map((x) => this.capped(x))]);
    const setup: AgentSetup = {
      root: t.root,
      parent: me.session,
      name: a.name as AgentName,
      depth: me.depth + 1,
      profile: (profile?.name ?? null) as never,
      role: profile?.role ?? null,
      skills: profile?.skills ?? null,
      brief_md,
      checks: a.brief.acceptance.filter((c) => c.check && c.check.kind !== "result_contains").map((c) => ({ criterion: c.id, kind: c.check!.kind as "file_exists" | "file_contains", path: c.check!.path!, text: c.check!.text })),
      limits: { tokens: limits.tokens, nanousd: login ? null : limits.nanousd },
      ...(mixedApi ? { required_api_lease: true } : {}),
      floor: t.floor,
      deny,
      tools: nativeTools(t.servers),
    };
    const effort = (a.effort ?? profile?.effort ?? null) as Effort | null;
    const init: InitArgs = {
      session: child,
      node: where.node,
      harness,
      model,
      effort,
      registry: t.registry,
      repo: where.repo ?? (a.workspace === "share" ? { provider: "session_share", node: where.node, parent: owner } : { provider: "session_fork", node: where.node, parent: me.owner }),
      prompt: firstPrompt(brief_md),
      device: t.device,
      created_at: iso(),
      tree: { root: t.root, parent: me.session, name: a.name as AgentName, depth: me.depth + 1, origin: "spawn" },
      agent: setup,
      prompt_actor: { kind: "control_plane" },
      prompt_origin: { kind: "brief", parent: me.session },
      placement: where.placement,
      allowed: t.nodes ?? [t.node],
      source,
      ...(t.on_offline ? { on_offline: t.on_offline } : {}),
      ...(t.move_after_ms ? { move_after_ms: t.move_after_ms } : {}),
    };
    const stopped = this.ctx.storage.transactionSync(() => {
      // Stopped during the awaits above: a child created now would run with no reader.
      const caller = this.agent(me.name)!;
      if (this.terminal(caller) || caller.killing) return true;
      this.sql.exec(
        `INSERT INTO agents(name, session, parent, depth, harness, model, effort, profile, workspace, owner, budget, criteria, roster, deny, created_at, node, repo, source, session_limits)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        a.name,
        child,
        me.name,
        me.depth + 1,
        harness,
        model,
        effort,
        profile?.name ?? null,
        a.workspace,
        owner,
        JSON.stringify(want),
        JSON.stringify(a.brief.acceptance),
        JSON.stringify(a.brief.roster ?? []),
        JSON.stringify(deny),
        Date.now(),
        where.node,
        JSON.stringify(init.repo),
        JSON.stringify(source),
        JSON.stringify(setup.limits),
      );
      const seq = this.logOp("spawn", { call, by: me.name, child, name: a.name });
      this.queue(child, { kind: "create", args: init });
      this.emit(me, `spawn/${seq}`, [
        {
          type: "spawn",
          payload: { call_id: call, child, name: a.name, profile: profile?.name ?? null, harness, model, effort, workspace: a.workspace, budget: want, depth: me.depth + 1, floor: t.floor, brief_sha256: sha },
        },
      ]);
      return false;
    });
    if (stopped) return err("killed", "you are being stopped, so no child was created");
    const { branch } = briefCtx;
    return ok(`spawned ${a.name} (${harness}, ${model}, ${source.kind === "gateway" ? "API key" : "subscription"}, ${a.workspace}) on ${where.name} as session ${child}.${branch ? ` Its work will be on branch ${branch}.` : ""} Wait for it with agents__wait.`, { session: child, name: a.name, node: where.node, branch, source, budget: want, effective: limits });
  }

  /**
   * Where a child runs (§1.6): the spawner's machine unless the spawn names another or `any`. A
   * spawner whose workspace lives on its node keeps its children there; a repo-backed spawner forks
   * across machines from the snapshot its node pushed (`fork` on the coord frame, never the model's
   * arguments), inside the tree's machine allow-list.
   */
  private async placeChild(me: Row, a: ArgsOf<"agents__spawn">, harness: HarnessId, model: string, source: ModelSource, cappedApi: boolean, fork: ForkRef | null): Promise<Reply | { node: NodeId; name: string; repo: RepoRef | null; placement: PlacementPayload }> {
    const t = this.init_()!;
    const mine = (me.node ?? t.node) as NodeId;
    const myRepo = me.repo ? (JSON.parse(me.repo) as RepoRef) : me.name === "root" ? (t.repo ?? null) : null;
    const remote = myRepo?.provider === "remote";
    const rows = await user(this.env).placementNodes();
    const target = a.node ?? "same";
    let pinned: NodeId | null = mine;
    if (target === "any") pinned = null;
    else if (target !== "same") {
      const hits = rows.filter((r) => r.node === target || r.name === target);
      if (hits.length > 1) return err("invalid", `more than one machine is named ${target}; name it by id`);
      if (!hits.length) return err("not_found", `no machine ${target}`);
      pinned = hits[0]!.node;
    }
    if (a.workspace === "share" && pinned !== mine && target !== "any") return err("invalid", "workspace share runs on your own machine; use fork to run elsewhere");
    if (!remote && pinned !== mine && target !== "any") return err("not_allowed", "this workspace is not on a shared remote, so its children run on your machine");
    if (!remote || a.workspace === "share") pinned = mine;
    const need: Need = { harness, model, provider: remote && a.workspace === "fork" ? "repo" : "git-worktree", pinned, spawner: mine, allowed: t.nodes ?? [t.node], exclude: [], source, cappedApi };
    const placed = place(need, rows);
    if (!placed.ok) {
      return placed.error === "not_allowed"
        ? err("not_allowed", `that machine is outside this tree's machine allow-list (${refusal(placed)})`)
        : loginOf(source) ? err("unavailable", `No allowed machine can run ${harness} with ${model} through this task's subscription. API-key fallback is disabled.`) : err("unavailable", `no machine can run ${harness} here: ${refusal(placed)}`);
    }
    let repo: RepoRef | null = null;
    if (remote && a.workspace === "fork") {
      if (!fork) return err("unavailable", "your node sent no snapshot of your worktree, so a fork cannot leave your machine");
      // `fork` is the node's word, and the child's machine gets to use git on whatever it names.
      if (fork.repo !== myRepo.repo) return err("invalid", "a fork must stay on your own repo");
      repo = { provider: "remote", repo: fork.repo, base: fork.base };
    }
    const name = rows.find((r) => r.node === placed.node)!.name;
    return { node: placed.node, name, repo, placement: { node: placed.node, previous: null, reason: placed.reason, need: needOf(need), candidates: placed.candidates } };
  }

  // ---------- status, wait, cancel ----------

  private status(a: Row): AgentStatus {
    const r = a.result ? (JSON.parse(a.result) as TurnResult) : null;
    const sub = this.subtree(a);
    const state = (a.killing && !this.terminal(a) ? a.state : a.state) as SessionState;
    return {
      ...(a.budget_refusal ? { budget_refusal: JSON.parse(a.budget_refusal) as BudgetRefusal } : {}),
      name: a.name,
      session: a.session,
      harness: a.harness,
      model: a.model,
      depth: a.depth,
      state,
      task: taskState(a),
      turn: a.turn,
      spent: this.spent(a),
      subtree_spent: { tokens: a.sub_tokens, nanousd: a.sub_nanousd, wall_ms: Math.max(...sub.map((x) => this.spent(x).wall_ms)) },
      budget: JSON.parse(a.budget) as Budget,
      result: a.verdict ? { text: r?.text ?? "", verdict: a.verdict as never, rounds: a.send_backs } : null,
      killing: a.killing === 1 && !this.terminal(a),
    };
  }

  /** What the parent is told about a child's work, beside the verdict on its brief; null for the root, a share child and a child still working. */
  private workText(a: Row): string | null {
    if (a.parent === null || !(this.terminal(a) || a.killing || a.verdict !== null)) return null;
    const branch = branchOf(a.session);
    if (!this.returns(a)) {
      if (a.state === "failed") {
        const why = workOf(a).reason;
        return why ? `${a.name} ended failed: ${why}` : null;
      }
      return a.workspace === "fork" ? `work: branch ${branch} in your own repository; its last changes are committed when agents__status shows it done` : null;
    }
    if (!this.terminal(a)) {
      return a.returned === 2
        ? "work not returned: its machine has not confirmed the end of the session. Check again with agents__status"
        : "work not returned yet: the session is still closing";
    }
    const w = workOf(a);
    if (w.pushed) return `work returned: branch ${branch}, commit ${w.commit}. Commit your own uncommitted files first, then get it with: git fetch origin ${branch} && git merge ${w.commit}${w.reason ? `\nnote: ${w.reason}` : ""}`;
    if (w.unrecorded && !w.commit) return `work: not recorded before the upgrade; check branch ${branch}${w.reason ? `\nnote: ${w.reason}` : ""}`;
    if (a.state !== "failed" && !w.commit && !w.reason) return "no work returned: its machine reported no changes";
    const why = w.reason ?? (a.state === "failed" ? "the session failed" : "its machine did not push it");
    return `work not returned: ${why}${w.commit ? `. Commit ${w.commit} is only on machine ${a.node}` : ""}`;
  }

  /** The work line's facts, for the structured half of a reply. */
  private workData(a: Row): { branch: string; commit: string | null; returned: boolean; note: string | null } | null {
    if (!this.returns(a)) return null;
    const w = workOf(a);
    if (w.unrecorded && !w.commit) return null;
    return { branch: branchOf(a.session), commit: w.commit, returned: w.pushed, note: w.reason };
  }

  private report(a: Row): AgentStatus & { work: ReturnType<SwarmDO["workData"]> } {
    return { ...this.status(a), work: this.workData(a) };
  }

  private statusText(s: AgentStatus): string {
    const work = this.workText(this.agent(s.name)!);
    const head = `${s.name} (${s.harness}, ${s.state}${s.killing ? ", stopping" : ""}, turn ${s.turn}, $${(s.subtree_spent.nanousd / 1e9).toFixed(4)})`;
    const line = work ? `\n${work}` : "";
    if (s.budget_refusal) return `${head}: ${budgetRefusalText(s.budget_refusal)}${line}${s.result?.text ? `\n\n${s.result.text}` : ""}`;
    return s.result ? `${head}: verdict ${s.result.verdict} after ${s.result.rounds} send-back(s)${work ? `${line}\nresult:` : "; result:"}\n${s.result.text}` : `${head}${line}`;
  }

  async agentsStatus(me: Row, _call: string, a: ArgsOf<"agents__status">): Promise<Reply> {
    const rows = a.agents ? a.agents.map((n) => this.agent(n)) : this.children(me.name);
    if (rows.some((r) => !r)) return err("not_found", "no such agent in this tree");
    const st = (rows as Row[]).map((r) => this.report(r));
    return ok(st.length ? st.map((s) => this.statusText(s)).join("\n\n") : "no children", { agents: st });
  }

  private evalWait(w: Waiter): Reply | null {
    const me = this.agent(w.agent);
    if (!me || me.killing || this.terminal(me)) return err("killed", "this agent is being stopped");
    if (w.kind === "wait") {
      const rows = w.targets.map((n) => this.agent(n)!);
      const pending = rows.filter((r) => !this.finished(r));
      if (pending.length) return null;
      return this.waitReply(me, rows, [], false);
    }
    const unread = this.unread(me).filter((m) => (w.targets[0] ? m.sender === w.targets[0] : true));
    const target = this.agent(w.targets[0]);
    if (unread.length || (target && this.finished(target))) return this.inboxReply(me, w.since, target && this.finished(target) ? [target.name] : []);
    return null;
  }

  private waitReply(me: Row, finished: Row[], pending: AgentName[], timedOut: boolean): Reply {
    const st = finished.map((r) => this.report(r));
    for (const r of finished) this.sql.exec("UPDATE messages SET read_at = ? WHERE target = ? AND sender = ? AND kind = 'result' AND read_at IS NULL", Date.now(), me.name, r.name);
    const text = [
      ...st.map((s) => this.statusText(s)),
      ...(pending.length ? [`still pending: ${pending.join(", ")}${timedOut ? " (timed out; call agents__wait again)" : ""}`] : []),
    ].join("\n\n");
    return ok(text || "nothing to wait for", { finished: st, pending, timed_out: timedOut });
  }

  async agentsWait(me: Row, call: string, a: ArgsOf<"agents__wait">): Promise<Reply> {
    const rows = a.agents.map((n) => this.agent(n));
    if (rows.some((r) => !r)) return err("not_found", `no such agent: ${a.agents.filter((n, i) => !rows[i]).join(", ")}`);
    const targets = rows as Row[];
    if (targets.some((r) => !this.isAncestor(me, r))) return err("not_allowed", "you can wait only for your own descendants");
    return this.longPoll(me, call, "wait", targets.map((r) => r.name), null, a.timeout_ms);
  }

  async agentsInbox(me: Row, call: string, a: ArgsOf<"agents__inbox">): Promise<Reply> {
    if (a.wait_for && !this.agent(a.wait_for)) return err("not_found", `no agent ${a.wait_for}`);
    const problem = a.wait_for ? this.rosterProblem(me, this.agent(a.wait_for)!) : null;
    if (problem) return err("not_allowed", problem);
    const unread = this.unread(me);
    const target = this.agent(a.wait_for);
    if (unread.length || !a.wait_for || (target && this.finished(target))) return this.inboxReply(me, a.since, target && this.finished(target) ? [target.name] : []);
    return this.longPoll(me, call, "inbox", [a.wait_for as AgentName], a.since, a.timeout_ms);
  }

  /** Holds the reply until satisfied, the timeout, a deadlock, or this agent being stopped. */
  private longPoll(me: Row, call: string, kind: "wait" | "inbox", targets: AgentName[], since: string | null, timeoutMs: number | null): Promise<Reply> {
    const now = Date.now();
    const pending = targets.filter((n) => !this.finished(this.agent(n)!));
    const w0: Waiter = { agent: me.name, kind, targets, since, call, resolve: () => {}, timer: setTimeout(() => {}, 0) };
    clearTimeout(w0.timer);
    const immediate = this.evalWait(w0);
    if (immediate) return Promise.resolve(immediate);
    const blocked = pending.find((t) => this.sql.exec("SELECT 1 FROM blocked WHERE waiter = ? AND target = ? AND until > ?", me.name, t, now).toArray().length);
    if (blocked) return Promise.resolve(err("deadlock", `waiting on ${blocked} was part of a deadlock; do not wait on it again for a minute`));
    for (const t of pending) this.sql.exec("INSERT OR IGNORE INTO waits VALUES (?, ?, ?, ?)", me.name, t, kind, now);
    const cycle = this.findCycle(me.name);
    return new Promise<Reply>((resolve) => {
      const ms = Math.min(timeoutMs ?? WAIT_CEILING_MS, WAIT_CEILING_MS);
      const w: Waiter = {
        ...w0,
        resolve: (r) => resolve(r as Reply),
        timer: setTimeout(() => {
          if (!this.waiters.delete(call)) return;
          const rows = w.targets.map((n) => this.agent(n)!);
          if (kind === "wait") resolve(this.waitReply(me, rows.filter((r) => this.finished(r)), rows.filter((r) => !this.finished(r)).map((r) => r.name), true));
          else resolve({ ...this.inboxReply(this.agent(me.name)!, since, []), data: { messages: [], more: 0, expired: 0, finished: [], timed_out: true } as never });
        }, ms),
      };
      this.waiters.set(call, w);
      if (cycle) void this.deadlock(cycle);
    });
  }

  /** A path from `start` along wait edges back to `start`, if any. */
  private findCycle(start: AgentName): AgentName[] | null {
    const edges = this.sql.exec<{ waiter: AgentName; target: AgentName }>("SELECT waiter, target FROM waits").toArray();
    const next = (n: AgentName) => edges.filter((e) => e.waiter === n).map((e) => e.target);
    const path: AgentName[] = [];
    const seen = new Set<AgentName>();
    const dfs = (n: AgentName): boolean => {
      path.push(n);
      for (const m of next(n)) {
        if (m === start) return true;
        if (!seen.has(m)) {
          seen.add(m);
          if (dfs(m)) return true;
        }
      }
      path.pop();
      return false;
    };
    return dfs(start) ? path : null;
  }

  private async deadlock(cycle: AgentName[]): Promise<void> {
    const t = this.init_()!;
    const until = Date.now() + DEADLOCK_COOLDOWN_MS;
    const rows = cycle.map((n) => this.agent(n)!);
    const lca = this.lca(rows);
    this.ctx.storage.transactionSync(() => {
      const seq = this.logOp("deadlock", { cycle });
      for (let i = 0; i < cycle.length; i++) {
        const a = cycle[i]!;
        const b = cycle[(i + 1) % cycle.length]!;
        this.sql.exec("DELETE FROM waits WHERE waiter = ? AND target = ?", a, b);
        this.sql.exec("INSERT INTO blocked VALUES (?, ?, ?) ON CONFLICT(waiter, target) DO UPDATE SET until = excluded.until", a, b, until);
      }
      const notice = { type: "swarm", payload: { kind: "deadlock", cycle } };
      for (const r of rows) this.emit(r, `deadlock/${seq}`, [notice]);
      if (!rows.some((r) => r.session === t.root)) this.emit(t.root, `deadlock/${seq}`, [notice]);
      if (lca) this.pingInTx(lca, SWARM, `agents ${cycle.join(" and ")} were waiting on each other (a deadlock); their waits failed. Decide who goes first.`, "deadlock", `deadlock/${seq}`);
    });
    for (const [key, w] of this.waiters) {
      if (!cycle.includes(w.agent)) continue;
      this.waiters.delete(key);
      clearTimeout(w.timer);
      w.resolve(err("deadlock", `deadlock: ${cycle.join(" -> ")} -> ${cycle[0]} were all waiting on each other; this wait failed`, { cycle }));
    }
    await this.flush();
    await this.wakeIfIdle(lca);
  }

  private lca(rows: Row[]): Row | null {
    if (!rows.length) return null;
    const chains = rows.map((r) => this.chain(r).map((x) => x.name));
    const common = chains[0]!.find((n) => chains.every((c) => c.includes(n)));
    return this.agent(common ?? "root");
  }

  /** Re-evaluates every open long-poll after a state change. */
  private settleWaiters(): void {
    for (const [key, w] of this.waiters) {
      const r = this.evalWait(w);
      if (!r) continue;
      this.waiters.delete(key);
      clearTimeout(w.timer);
      this.sql.exec("DELETE FROM waits WHERE waiter = ?", w.agent);
      w.resolve(r);
    }
  }

  async agentsCancel(me: Row, call: string, a: ArgsOf<"agents__cancel">): Promise<Reply> {
    const target = this.agent(a.agent);
    if (!target) return err("not_found", `no agent ${a.agent}`);
    if (!this.isAncestor(me, target)) return err("not_allowed", "only an ancestor may cancel an agent");
    const killed = this.killInTx(target, "cancelled", agentParty(me), `cancel/${call}`);
    this.settleWaiters();
    return ok(`stopping ${a.agent} and its subtree (${killed.length} sessions)`, { subtree: killed });
  }

  // ---------- messages ----------

  private unread(a: Row): MsgRow[] {
    const now = Date.now();
    return this.sql.exec<MsgRow>("SELECT * FROM messages WHERE target = ? AND read_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY n", a.name, now).toArray();
  }

  private expiredCount(a: Row): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM messages WHERE target = ? AND read_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?", a.name, Date.now()).one().n;
  }

  private inboxReply(me: Row, since: string | null, finished: AgentName[]): Reply {
    let rows = this.unread(me);
    if (since) {
      const at = this.sql.exec<{ n: number }>("SELECT n FROM messages WHERE id = ?", since).toArray()[0]?.n ?? 0;
      rows = rows.filter((m) => m.n > at);
    }
    const shown = rows.slice(0, 20);
    for (const m of shown) this.sql.exec("UPDATE messages SET read_at = ? WHERE id = ?", Date.now(), m.id);
    const items = shown.map((m) => ({ id: m.id, from: JSON.parse(m.from_party) as Party, kind: m.kind, text: m.text, files: JSON.parse(m.files) as string[], data: m.data ? JSON.parse(m.data) : null, label: m.label }));
    const text = [
      ...items.map((m) => `[${m.id} from ${partyName(m.from)}, kind ${m.kind}]${m.label === "flagged" ? " [flagged by the communication validator]" : ""} ${m.text}`),
      ...finished.map((f) => `${f} has finished`),
    ].join("\n");
    return ok(text || "no messages", { messages: items, more: rows.length - shown.length, expired: this.expiredCount(me), finished });
  }

  /** The communication validator's context for `from` writing to `to`, and its verdict. */
  private validate(from: Row | null, subject: CommInput["subject"], texts: string[], o: { to?: Row | null; parts?: number; data_bytes?: number; roster_problem?: string | null; inbound?: boolean }): ReturnType<typeof communication> {
    const t = this.init_()!;
    let pair = { rounds: 0, recent: [] as string[] };
    if (from && o.to) {
      const [a, b] = [from.name, o.to.name].sort() as AgentName[] as [AgentName, AgentName];
      const r = this.sql.exec<{ rounds: number; recent: string }>("SELECT rounds, recent FROM pairs WHERE a = ? AND b = ?", a, b).toArray()[0];
      if (r) pair = { rounds: r.rounds, recent: JSON.parse(r.recent) as string[] };
    }
    const bodyKey = from && o.to ? `${from.name}>${o.to.name}:${texts.join("\n")}` : "";
    let budget: string | null = null;
    if (from) {
      const reached = capReached(this.fundingChain(from));
      if (reached) budget = `the budget (${reached.dim}) is spent`;
      else if (from.writes_turn === from.turn && from.writes >= WRITES_PER_TURN) budget = `${WRITES_PER_TURN} messages and board writes this turn already`;
    }
    return communication({
      subject,
      texts,
      parts: o.parts ?? 1,
      data_bytes: o.data_bytes ?? 0,
      roster_problem: o.roster_problem ?? null,
      pair_rounds: pair.rounds,
      max_pair_rounds: t.limits.max_pair_rounds,
      repeated: Boolean(bodyKey) && pair.recent.includes(bodyKey),
      budget_problem: budget,
      inbound: o.inbound ?? false,
    });
  }

  private countWrite(a: Row): void {
    if (a.writes_turn === a.turn) this.sql.exec("UPDATE agents SET writes = writes + 1 WHERE name = ?", a.name);
    else this.sql.exec("UPDATE agents SET writes = 1, writes_turn = ? WHERE name = ?", a.turn, a.name);
  }

  private bumpPair(from: Row, to: Row, texts: string[]): void {
    const [a, b] = [from.name, to.name].sort() as AgentName[] as [AgentName, AgentName];
    const key = `${from.name}>${to.name}:${texts.join("\n")}`;
    const r = this.sql.exec<{ rounds: number; recent: string }>("SELECT rounds, recent FROM pairs WHERE a = ? AND b = ?", a, b).toArray()[0];
    const recent = [...(r ? (JSON.parse(r.recent) as string[]) : []), key].slice(-10);
    this.sql.exec(
      "INSERT INTO pairs VALUES (?, ?, ?, ?) ON CONFLICT(a, b) DO UPDATE SET rounds = excluded.rounds, recent = excluded.recent",
      a,
      b,
      (r?.rounds ?? 0) + 1,
      JSON.stringify(recent),
    );
  }

  private rosterProblem(from: Row, to: Row): string | null {
    if (to.name === from.parent || to.parent === from.name) return null;
    if ((JSON.parse(from.roster) as string[]).includes(to.name)) return null;
    if ((JSON.parse(to.roster) as string[]).includes(from.name)) return null;
    return `${to.name} is not your parent, your child or on your brief's roster`;
  }

  /**
   * Stores one message per receiver and queues its events: `out` in the sender's log with its
   * validation, `in` in each receiver's. Caller holds the transaction.
   */
  private deliver(o: { from: Party; sender: Row | null; to: string; receivers: Row[]; kind: string; text: string; files: string[]; data: Record<string, unknown> | null; label: "flagged" | null; call: string | null; ttl_s: number | null; causation: string | null; tag: string; validation?: unknown; log?: boolean }): string {
    const t = this.init_()!;
    const id = `msg_${ulid()}`;
    const now = Date.now();
    const n = (this.sql.exec<{ n: number | null }>("SELECT max(n) AS n FROM messages").one().n ?? 0) + 1;
    const never = o.kind === "result" || o.kind === "claim" || o.kind === "ping";
    const ttl = never ? null : (o.ttl_s ?? TTL_DEFAULT_S);
    const parts = [{ kind: "text", text: o.text }, ...(o.data ? [{ kind: "data", data: o.data }] : []), ...o.files.map((path) => ({ kind: "file_ref", path, commit: null }))];
    const message = { message_id: id, role: "agent", parts, context_id: t.root, task_id: o.sender?.session ?? null, metadata: { kind: o.kind, causation: o.causation, ttl_s: ttl } };
    for (const r of o.receivers) {
      this.sql.exec(
        "INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)",
        o.receivers.length > 1 ? `${id}.${r.name}` : id,
        n,
        o.sender?.name ?? null,
        JSON.stringify(o.from),
        r.name,
        o.kind,
        o.text,
        JSON.stringify(o.files),
        o.data ? JSON.stringify(o.data) : null,
        o.label,
        now,
        ttl === null ? null : now + ttl * 1000,
        o.causation,
      );
      if (o.sender) this.bumpPair(o.sender, r, [o.text]);
      this.emit(r, `${o.tag}/in/${r.name}`, [{ type: "agent_message", payload: { direction: "in", from: o.from, to: o.to, message, call_id: o.call, delivered_to: [], label: o.label } }]);
    }
    // `log: false` keeps the sender's `out` event from following its session's last status.
    if (o.sender && o.log !== false) {
      this.countWrite(o.sender);
      const out = { type: "agent_message", payload: { direction: "out", from: o.from, to: o.to, message, call_id: o.call, delivered_to: o.receivers.map((r) => r.session), label: o.label } };
      this.emit(o.sender, `${o.tag}/out`, o.validation ? [{ type: "validation", payload: o.validation }, out] : [out]);
    }
    return id;
  }

  async agentsSend(me: Row, call: string, a: ArgsOf<"agents__send">): Promise<Reply> {
    if (a.to.startsWith("topic:")) return this.publish(me, call, { topic: a.to.slice(6), kind: a.kind, text: a.text });
    if (a.to.startsWith("a2a:")) return err("invalid", "call external agents with a2a__call");
    const receivers: Row[] = a.to === "parent" ? [this.agent(me.parent)].filter((x): x is Row => !!x) : a.to === "children" ? this.children(me.name).filter((c) => this.live(c)) : [this.agent(a.to.slice(6))].filter((x): x is Row => !!x);
    if (!receivers.length) return err(a.to === "children" ? "gone" : "not_found", a.to === "children" ? "you have no live children" : `no agent for ${a.to}`);
    const gone = receivers.filter((r) => this.terminal(r) || r.killing);
    if (a.to.startsWith("agent:") && gone.length) return err("gone", `${a.to.slice(6)} has finished; nothing was delivered`);
    const to = receivers.length === 1 ? receivers[0]! : null;
    const roster = receivers.map((r) => this.rosterProblem(me, r)).find(Boolean) ?? null;
    const data_bytes = a.data ? JSON.stringify(a.data).length : 0;
    const v = this.validate(me, "message", [a.text], { to, parts: 1 + (a.data ? 1 : 0) + (a.files?.length ?? 0), data_bytes, roster_problem: roster });
    const tag = `send/${call}`;
    const subjectId = `msg_${call}`;
    const validation = { validator: "communication", subject: { message: subjectId }, verdict: v.verdict, round: null, checks: v.checks };
    if (v.verdict === "reject") {
      this.ctx.storage.transactionSync(() => this.emit(me, tag, [{ type: "validation", payload: validation }]));
      return err("rejected", `the communication validator rejected this message: ${v.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; ")}`, { validation: v });
    }
    let id = "";
    this.ctx.storage.transactionSync(() => {
      id = this.deliver({ from: agentParty(me), sender: me, to: a.to, receivers: receivers.filter((r) => !gone.includes(r)), kind: a.kind, text: a.text, files: a.files ?? [], data: a.data, label: v.verdict === "flag" ? "flagged" : null, call, ttl_s: a.ttl_s, causation: a.causation, tag, validation: { ...validation, subject: { message: "pending" } } });
    });
    this.fixValidationSubject(me, tag, id);
    this.settleWaiters();
    for (const r of receivers) await this.wakeIfIdle(r);
    return ok(`delivered ${id} to ${receivers.map((r) => r.name).join(", ")}${v.verdict === "flag" ? " (flagged by the communication validator)" : ""}`, { message: id, delivered_to: receivers.map((r) => r.name), label: v.verdict === "flag" ? "flagged" : null });
  }

  /** The validation queued with a message names the message id minted inside `deliver`. */
  private fixValidationSubject(me: Row, tag: string, id: string): void {
    const rows = this.sql.exec<{ id: number; body: string }>("SELECT id, body FROM outbox WHERE session = ? AND kind = 'events'", me.session).toArray();
    for (const r of rows) {
      const out = JSON.parse(r.body) as Extract<Out, { kind: "events" }>;
      let changed = false;
      for (const d of out.drafts) {
        if (d.rest.startsWith(`sw/${tag}/out/`) && d.type === "validation") {
          (d.payload as { subject: unknown }).subject = { message: id };
          changed = true;
        }
      }
      if (changed) this.sql.exec("UPDATE outbox SET body = ? WHERE id = ?", JSON.stringify(out), r.id);
    }
  }

  async publish(me: Row, call: string, a: { topic: string; kind: string; text: string }): Promise<Reply> {
    const t = this.init_()!;
    if (a.topic === "board") return err("not_allowed", "topic board is read-only; it carries the board's claim notices");
    const subs = await topic(this.env, t.root, a.topic).subscribers();
    const receivers = subs.map((s) => this.agent(s.agent)).filter((r): r is Row => !!r && r.name !== me.name && this.live(r));
    const v = this.validate(me, "message", [a.text], { roster_problem: null });
    const tag = `publish/${call}`;
    if (v.verdict === "reject") {
      this.ctx.storage.transactionSync(() => this.emit(me, tag, [{ type: "validation", payload: { validator: "communication", subject: { message: `msg_${call}` }, verdict: "reject", round: null, checks: v.checks } }]));
      return err("rejected", `the communication validator rejected this message: ${v.checks.filter((c) => !c.ok).map((c) => c.detail).join("; ")}`);
    }
    let id = "";
    this.ctx.storage.transactionSync(() => {
      id = this.deliver({ from: agentParty(me), sender: me, to: `topic:${a.topic}`, receivers, kind: a.kind, text: a.text, files: [], data: null, label: v.verdict === "flag" ? "flagged" : null, call, ttl_s: null, causation: null, tag, validation: { validator: "communication", subject: { message: "pending" }, verdict: v.verdict, round: null, checks: v.checks } });
    });
    this.fixValidationSubject(me, tag, id);
    await this.registerTopic(t.root, a.topic);
    await topic(this.env, t.root, a.topic).publish(me.name, id);
    this.settleWaiters();
    for (const r of receivers) await this.wakeIfIdle(r);
    return ok(`published ${id} to ${receivers.length} subscriber(s) of ${a.topic}`, { message: id, delivered_to: receivers.map((r) => r.name), label: v.verdict === "flag" ? "flagged" : null });
  }

  async topicSubscribe(me: Row, _call: string, a: ArgsOf<"topic__subscribe">): Promise<Reply> {
    await this.registerTopic(this.init_()!.root, a.topic);
    await topic(this.env, this.init_()!.root, a.topic).subscribe(me.name, me.session);
    return ok(`subscribed to ${a.topic}`);
  }

  // ---------- pings ----------

  private pingInTx(target: Row, from: Party, note: string, reason: "agent" | "stuck" | "deadlock" | "limit", tag: string): void {
    this.sql.exec("INSERT INTO pings(target, from_party, note, reason, rest, created_at) VALUES (?, ?, ?, ?, ?, ?)", target.name, JSON.stringify(from), note, reason, `sw/${tag}/ping/0`, Date.now());
    this.sql.exec("INSERT INTO outbox(session, kind, body) VALUES (?, 'events', ?)", target.session, JSON.stringify({ kind: "events", drafts: [{ rest: `sw/${tag}/ping/0`, type: "ping", payload: { from, note, reason } }] }));
  }

  async agentsPing(me: Row, call: string, a: ArgsOf<"agents__ping">): Promise<Reply> {
    const target = this.agent(a.agent);
    if (!target) return err("not_found", `no agent ${a.agent}`);
    if (!this.live(target)) return err("gone", `${a.agent} has finished`);
    const ancestor = this.isAncestor(me, target);
    const peer = (JSON.parse(me.roster) as string[]).includes(target.name);
    if (!ancestor && !peer) return err("not_allowed", "you may ping your descendants, and agents on your roster once a minute");
    if (!ancestor) {
      const last = this.sql.exec<{ at: number }>("SELECT at FROM peer_pings WHERE sender = ? AND target = ?", me.name, target.name).toArray()[0];
      if (last && Date.now() - last.at < PEER_PING_GAP_MS) return err("not_allowed", "you pinged this peer less than a minute ago");
    }
    const v = this.validate(me, "ping", [a.note], { roster_problem: null });
    if (v.verdict === "reject") return err("rejected", `the communication validator rejected this ping: ${v.checks.filter((c) => !c.ok).map((c) => c.detail).join("; ")}`);
    this.ctx.storage.transactionSync(() => {
      if (!ancestor) this.sql.exec("INSERT INTO peer_pings VALUES (?, ?, ?) ON CONFLICT(sender, target) DO UPDATE SET at = excluded.at", me.name, target.name, Date.now());
      this.countWrite(me);
      this.pingInTx(target, agentParty(me), a.note, "agent", `ping/${call}`);
    });
    await this.wakeIfIdle(target);
    return ok(`pinged ${a.agent}; it sees the note, attributed to you, at its next tool result or turn`);
  }

  // ---------- board ----------

  async boardList(_me: Row): Promise<Reply> {
    const view = await board(this.env, this.init_()!.root).view();
    return ok(renderBoard(view), view);
  }

  async boardWrite(me: Row, call: string, w: BoardWrite, texts: string[]): Promise<Reply> {
    const t = this.init_()!;
    const tag = `board/${call}`;
    const v = texts.length ? this.validate(me, "board", texts, {}) : null;
    const validation = v ? { type: "validation", payload: { validator: "communication", subject: { board: call }, verdict: v.verdict, round: null, checks: v.checks } } : null;
    if (v?.verdict === "reject") {
      this.ctx.storage.transactionSync(() => this.emit(me, tag, [validation!, { type: "board", payload: { call_id: call, op: w.op, key: "task" in w ? w.task : "key" in w ? w.key : w.name, ok: false, refusal: null, version: 0 } }]));
      return err("rejected", `the communication validator rejected this board text: ${v.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; ")}`);
    }
    const r = await board(this.env, t.root).write(me.name, w, v?.verdict === "flag" ? "flagged" : null, call);
    if ("error" in r) return unknownOutcome(w.op);
    let claimTo: Row[] = [];
    if (r.ok && w.op === "claim") {
      const subs = await topic(this.env, t.root, "board").subscribers();
      claimTo = subs.map((s) => this.agent(s.agent)).filter((x): x is Row => !!x && x.name !== me.name && this.live(x));
    }
    this.ctx.storage.transactionSync(() => {
      this.countWrite(me);
      this.emit(me, tag, [...(validation ? [validation] : []), { type: "board", payload: { call_id: call, op: w.op, key: r.key, ok: r.ok, refusal: r.refusal, version: r.version } }]);
      if (claimTo.length) this.deliver({ from: SWARM, sender: null, to: "topic:board", receivers: claimTo, kind: "claim", text: `${me.name} claimed ${r.key}`, files: [], data: null, label: null, call, ttl_s: null, causation: null, tag: `${tag}/claim` });
    });
    const text = r.ok ? `${w.op} ${r.key}: ok (board version ${r.version})\n${renderBoard(r.view)}` : `${w.op} ${r.key}: refused, ${r.refusal}\n${renderBoard(r.view)}`;
    return r.ok ? ok(text, { board: r.view }) : err("conflict", text, { refusal: r.refusal, board: r.view });
  }

  // ---------- A2A out ----------

  async a2aCall(me: Row, call: string, a: ArgsOf<"a2a__call">): Promise<Reply> {
    const t = this.init_()!;
    const agent = t.registry.items.find((i) => i.kind === "a2a_agent" && i.name === a.agent) as Extract<RegistryItem, { kind: "a2a_agent" }> | undefined;
    if (!agent) return err("not_found", `no registered A2A agent ${a.agent}`);
    const v = this.validate(me, "message", [a.text], { roster_problem: null });
    const id = `msg_${ulid()}`;
    const message = { message_id: id, role: "user", parts: [{ kind: "text", text: a.text }], context_id: t.root, task_id: me.session, metadata: { kind: "request", causation: null, ttl_s: null } };
    const validation = { type: "validation", payload: { validator: "communication", subject: { message: id }, verdict: v.verdict, round: null, checks: v.checks } };
    this.ctx.storage.transactionSync(() => {
      this.emit(me, `a2a/${call}`, v.verdict === "reject" ? [validation] : [{ type: "agent_message", payload: { direction: "out", from: agentParty(me), to: `a2a:${a.agent}`, message, call_id: call, delivered_to: [], label: v.verdict === "flag" ? "flagged" : null } }, validation]);
      if (v.verdict !== "reject") this.sql.exec("INSERT INTO a2a_out(id, session, agent) VALUES (?, ?, ?)", id, me.session, a.agent);
    });
    if (v.verdict === "reject") return err("rejected", `the communication validator rejected this message: ${v.checks.filter((c) => !c.ok).map((c) => c.detail).join("; ")}`);
    return ok(`calling ${a.agent}`, { agent: a.agent, card_url: agent.card_url, auth: agent.auth, message_id: id });
  }

  /** The hub's answer to this session's own pending `a2a__call` (carry-over d): never another session's, never twice. */
  async a2aReply(me: Row, call: string, a: ArgsOf<"a2a__reply">): Promise<Reply> {
    const t = this.init_()!;
    const out = this.sql.exec<{ agent: string; replied: number }>("SELECT agent, replied FROM a2a_out WHERE id = ? AND session = ?", a.out, me.session).toArray()[0];
    if (!out || out.replied || out.agent !== a.agent) return err("not_allowed", "a reply answers a pending a2a__call of this session, once");
    this.sql.exec("UPDATE a2a_out SET replied = 1 WHERE id = ?", a.out);
    const text = a.error ? `error: ${a.error}` : (a.text ?? "");
    const v = this.validate(null, "message", [text], { inbound: true });
    const id = `msg_${ulid()}`;
    const message = { message_id: id, role: "agent", parts: [{ kind: "text", text }], context_id: t.root, task_id: me.session, metadata: { kind: "result", causation: a.out, ttl_s: null } };
    this.ctx.storage.transactionSync(() =>
      this.emit(me, `a2a-reply/${call}`, [
        { type: "validation", payload: { validator: "communication", subject: { message: id }, verdict: v.verdict, round: null, checks: v.checks } },
        ...(v.verdict === "reject" ? [] : [{ type: "agent_message", payload: { direction: "in", from: { kind: "a2a_agent", agent: a.agent }, to: `agent:${me.name}`, message, call_id: call, delivered_to: [], label: v.verdict === "flag" ? "flagged" : null } }]),
      ]),
    );
    if (a.error) return err("unavailable", `${a.agent} failed: ${a.error}`);
    if (v.verdict === "reject") return err("rejected", `the reply from ${a.agent} was rejected by the communication validator`);
    return ok(`${a.agent} replied (${a.state ?? "message"}):\n${text}`, { text, state: a.state });
  }

  // ---------- kill ----------

  /** Post-order over the live subtree of `top`: each gets a close request; unstarted ones end now. */
  private killInTx(top: Row, reason: CloseReason, by: Party, tag: string): SessionId[] {
    const t = this.init_()!;
    const victims = this.subtree(top).filter((x) => !this.terminal(x) && !x.killing && x.closing === 0);
    const seq = this.logOp("kill", { top: top.name, reason, by, victims: victims.map((v) => v.name) });
    // Already told to close, so no second request; a cancel also stops the wait for its push. A limit
    // does not: an idle parent would close before the report reached it.
    if (reason === "cancelled") for (const x of this.subtree(top)) if (x.closing && !this.terminal(x) && this.returns(x) && x.returned === 0) this.sql.exec("UPDATE agents SET killing = 1 WHERE name = ?", x.name);
    for (const v of victims) {
      this.sql.exec("UPDATE agents SET killing = 1, last_progress_at = ? WHERE name = ?", Date.now(), v.name);
      if (v.state === "queued") this.queue(v.session, { kind: "end_unstarted", state: "cancelled", detail: `killed: ${reason}` });
      // Unstarted ones too: a machine may hold the start and have lost its ack.
      this.emit(v, `kill/${seq}`, [{ type: "close_request", payload: { reason, by } }]);
    }
    const notice = { type: "swarm", payload: { kind: "killed", by, subtree: victims.map((v) => v.session), reason } };
    this.emit(t.root, `${tag}/killed/${seq}`, [notice]);
    if (top.session !== t.root) this.emit(top, `${tag}/killed/${seq}`, [notice]);
    return victims.map((v) => v.session);
  }

  /** Kills the subtree rooted at agent `name` (the PWA, a user cancel, or a limit). */
  async kill(name: string, reason: CloseReason, by: Party): Promise<SessionId[]> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      const top = this.agent(name);
      if (!top) return [];
      const subtree = this.ctx.storage.transactionSync(() => this.killInTx(top, reason, by, `kill/${reason}`));
      this.settleWaiters();
      await this.flush();
      if (top.parent) await this.engine(top.parent);
      return subtree;
    } finally {
      this.repl.commit(resend("kill", { name, reason, by }, `${name}/${reason}`));
    }
  }

  /**
   * What a follow-up message to `sessionId` needs from the tree (docs/M5.1-PLAN.md §1.3): whether
   * it is a conversation root and how many of its descendants still run. SessionDO decides the
   * rest inside its own transaction. A read: no descendant can start while the root is idle.
   */
  conversationOf(sessionId: SessionId): { conversation: boolean; live_descendants: number } {
    const a = this.bySession(sessionId);
    if (!a || a.parent !== null || !a.conversation) return { conversation: false, live_descendants: 0 };
    return { conversation: true, live_descendants: this.liveDescendants(a).length };
  }

  /**
   * Stop of a conversation: the root's SessionDO already wrote its cancel and close in one
   * transaction, so the root is only marked closing here (no second close, and no engine prompt
   * or wall-time kill after it); its live descendants are killed as a cancel kills them.
   */
  async stopConversation(by: Party, running: boolean): Promise<SessionId[]> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      const root = this.agent("root");
      if (!root || !root.conversation) return [];
      const killed = this.ctx.storage.transactionSync(() => {
        if (root.closing || root.killing) return [];
        const seq = this.logOp("stop", { by, running });
        this.sql.exec("UPDATE agents SET closing = 1, killing = ? WHERE name = 'root'", running ? 1 : 0);
        return this.children(root.name).flatMap((c) => this.killInTx(c, "cancelled", by, `stop/${seq}`));
      });
      this.settleWaiters();
      await this.flush();
      return killed;
    } finally {
      this.repl.commit(resend("stopConversation", { by, running }, "stop"));
    }
  }

  // ---------- progress and the turn engine ----------

  /** SessionDO's feed (§1.9): every event after its watermark, at least once, in order. */
  async progress(sessionId: SessionId, items: { seq: number; ts: string; type: string; payload: Record<string, unknown> }[], _upto: number): Promise<void> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      const me = this.bySession(sessionId);
      if (!me) return;
      let turnEnded = false;
      const refused: Dim[] = [];
      let sessionRefused = false;
      let treeRefused = false;
      let blocked: "session" | "tree" | null = null;
      let ended = false;
      let removedAt: number | null = null;
      let limit: { at: Row; dim: Dim; spent: number; cap: number } | null = null;
      this.ctx.storage.transactionSync(() => {
        const a = this.bySession(sessionId)!;
        let charged = a.charged_seq;
        const now = Date.now();
        for (const it of items) {
          if (it.seq <= charged) continue;
          charged = it.seq;
          const p = it.payload;
          this.sql.exec("UPDATE agents SET last_progress_at = ?, stuck_since = NULL WHERE name = ?", now, a.name);
          switch (it.type) {
            case "model_call": {
              if (p.outcome === "rejected_budget") {
                if (p.error === "session_budget_reached_tokens") { sessionRefused = true; refused.push("tokens"); }
                else if (p.error === "session_budget_reached_nanousd") { sessionRefused = true; refused.push("nanousd"); }
                else if (p.error === "session_budget_reached") sessionRefused = true;
                else if (p.error === "tree_budget_reached") treeRefused = true;
                if (p.error === "tree_budget_reached" || p.error === "session_budget_reached" || p.error === "session_budget_reached_tokens" || p.error === "session_budget_reached_nanousd") {
                  const refusal: BudgetRefusal = { reason: p.error, scope: p.error === "tree_budget_reached" ? "tree" : "session", limit: p.error === "session_budget_reached_tokens" ? "tokens" : p.error === "session_budget_reached_nanousd" ? "nanousd" : null, spent: null, cap: null };
                  this.sql.exec("UPDATE agents SET budget_refusal = ? WHERE name = ? AND budget_refusal IS NULL", JSON.stringify(refusal), a.name);
                }
              }
              if (p.outcome !== "ok" && p.cost === null) break;
              const tk = p.tokens as { input_total: number; output: number } | null;
              const tokens = tk ? tk.input_total + tk.output : 0;
              const nanousd = (p.cost as { nanousd: number } | null)?.nanousd ?? 0;
              this.logOp("charge", { agent: a.name, seq: it.seq, tokens, nanousd });
              this.sql.exec("UPDATE agents SET tokens = tokens + ?, nanousd = nanousd + ? WHERE name = ?", tokens, nanousd, a.name);
              for (const x of this.chain(a)) this.sql.exec("UPDATE agents SET sub_tokens = sub_tokens + ?, sub_nanousd = sub_nanousd + ? WHERE name = ?", tokens, nanousd, x.name);
              break;
            }
            case "status": {
              const state = p.state as string;
              if (state === "running" && a.started_at === null) this.sql.exec("UPDATE agents SET started_at = ? WHERE name = ? AND started_at IS NULL", now, a.name);
              if (state === "idle") turnEnded = true;
              if (TERMINAL.has(state)) ended = true;
              this.sql.exec("UPDATE agents SET state = ?, turn = coalesce(?, turn), stop_reason = coalesce(?, stop_reason) WHERE name = ?", state, (p.turn as number | undefined) ?? null, (p.stop_reason as string | undefined) ?? null, a.name);
              if (state === "idle" || TERMINAL.has(state)) this.sql.exec("DELETE FROM waits WHERE waiter = ?", a.name);
              const detail = p.detail as string | undefined;
              if (state === "failed" && detail === "node_removed") {
                removedAt = it.seq;
                this.noteWork(a.name, (w) => (w.reason = [MACHINE_REMOVED, w.reason].filter(Boolean).join("; ").slice(0, 500)));
              } else if (state === "failed" && detail) this.noteWork(a.name, (w) => (w.reason ??= detail.slice(0, 500)));
              break;
            }
            case "placement":
              this.sql.exec("UPDATE agents SET node = ? WHERE name = ?", p.node as string, a.name);
              break;
            case "workspace": {
              const commit = p.commit as string;
              const pushed = p.pushed as { ref: string; commit: string } | null | undefined;
              this.noteWork(a.name, (w) => {
                w.commit = commit;
                w.pushed = pushed?.ref === `refs/heads/${branchOf(a.session)}` && pushed.commit === commit;
              });
              break;
            }
            case "error":
              if (p.where === "node.job") {
                // The person's next message can run as the refused prompt's turn, so the alarm alone would take it for seen.
                const cur = this.agent(a.name)!;
                if (cur.turn < cur.prompted) this.unsend(a.name);
              }
              if (p.where === "workspace") this.noteWork(a.name, (w) => (w.reason = [w.reason, p.message as string].filter(Boolean).join("; ").slice(0, 500)));
              break;
            case "result":
              this.sql.exec("UPDATE agents SET result = ? WHERE name = ?", JSON.stringify(p), a.name);
              break;
            case "approval_request":
              this.sql.exec("UPDATE agents SET pending_approvals = pending_approvals + 1 WHERE name = ?", a.name);
              break;
            case "approval":
              this.sql.exec("UPDATE agents SET pending_approvals = max(0, pending_approvals - 1) WHERE name = ?", a.name);
              break;
            case "tool_call":
              if (p.native_subagent === true) this.sql.exec("UPDATE agents SET native_subagents = native_subagents + 1 WHERE name = ?", a.name);
              break;
          }
        }
        this.sql.exec("UPDATE agents SET charged_seq = ? WHERE name = ?", charged, a.name);
        const fresh = this.bySession(sessionId)!;
        // Nobody will read its children now. One on the removed machine ends as failed by itself.
        if (removedAt !== null) {
          const root = this.init_()!.node;
          for (const c of this.children(a.name)) if (this.live(c) && c.verdict === null && (c.node ?? root) !== (fresh.node ?? root)) this.killInTx(c, "killed", SWARM, `node-removed/${removedAt}/${c.name}`);
        }
        const chain = this.chain(fresh);
        const hit = capReached(this.fundingChain(fresh));
        if (hit && !chain[hit.at]!.killing) limit = { at: chain[hit.at]!, dim: hit.dim, spent: hit.spent, cap: hit.cap };
        if (!limit && !fresh.killing && sessionRefused) {
          const fence = this.sessionLimits(fresh);
          const dim = refused.find((d) => d !== "wall_ms" && fence[d] !== null);
          if (dim !== undefined && dim !== "wall_ms") limit = { at: fresh, dim, spent: this.spent(fresh)[dim], cap: fence[dim]! };
          else blocked = "session";
        }
        if (!limit && !blocked && !fresh.killing && treeRefused && fresh.parent !== null && this.source(fresh).kind === "gateway" && loginOf(this.init_()!.source)) blocked = "tree";
      });
      if (limit) await this.limitKill(limit);
      else if (blocked) await this.budgetBlocked(this.bySession(sessionId)!, blocked);
      // The engine first: a held agents__wait then gets the verdict and the reason in that reply.
      if (turnEnded || ended) await this.engine(me.name);
      this.settleWaiters();
      await this.flush();
      // Every ancestor: one may wait on this agent through a parent that has itself ended.
      if (ended) for (const x of this.chain(me).slice(1)) await this.engine(x.name);
    } finally {
      this.repl.commit(resend("progress", { sessionId, items, upto: _upto }, `${sessionId}@${_upto}`));
    }
  }

  /** Folds what a node said about its work, until the parent has been told the final outcome. */
  private noteWork(name: string, change: (w: Work) => void): void {
    const a = this.agent(name)!;
    if (a.returned === 1) return;
    const w = workOf(a);
    change(w);
    this.sql.exec("UPDATE agents SET work = ? WHERE name = ?", JSON.stringify(w), name);
  }

  private async budgetBlocked(a: Row, kind: "session" | "tree"): Promise<void> {
    const t = this.init_()!;
    this.ctx.storage.transactionSync(() => {
      const seq = this.logOp("budget_refused", { agent: a.name, kind });
      const message = kind === "tree" ? `API helper ${a.name} could not reserve its next request against the shared task allowance and was stopped.` : `${a.name} could not reserve its next request within its session budget and was stopped.`;
      const error = { type: "error", payload: { where: kind === "tree" ? "api_helper_budget" : "session_budget", message, raw: { session: a.session, reason: kind === "tree" ? "tree_budget_reached" : "session_budget_reached" } } };
      this.emit(a, `budget-refused/${seq}`, [error]);
      if (a.session !== t.root) this.emit(t.root, `budget-refused/${seq}`, [error]);
      this.killInTx(a, "limit", SWARM, `budget-refused/${seq}`);
    });
    this.settleWaiters();
    await this.flush();
    if (a.parent) await this.engine(a.parent);
  }

  private async limitKill(l: { at: Row; dim: string; spent: number; cap: number }): Promise<void> {
    const t = this.init_()!;
    this.ctx.storage.transactionSync(() => {
      const seq = this.logOp("limit", { agent: l.at.name, dim: l.dim, spent: l.spent, cap: l.cap });
      const helperAllowance = l.dim === "nanousd" && l.at.session === t.root && t.api_helpers?.kind === "enabled" && loginOf(t.source);
      const notice = { type: "swarm", payload: { kind: "limit", limit: l.dim, scope: l.at.session, spent: l.spent, cap: l.cap, action: helperAllowance ? "refused" : "killed" } };
      this.emit(l.at, `limit/${seq}`, [notice]);
      if (l.at.session !== t.root) this.emit(t.root, `limit/${seq}`, [notice]);
      const victims = helperAllowance ? this.all().filter((a) => a.parent !== null && this.source(a).kind === "gateway" && this.live(a)) : [l.at];
      for (const a of victims) {
        if (l.dim === "tokens" || l.dim === "nanousd") {
          const previous = this.agent(a.name)?.budget_refusal;
          const refusal: BudgetRefusal = { ...(previous ? JSON.parse(previous) as BudgetRefusal : { reason: "budget_limit_reached", scope: helperAllowance ? "tree" : "session" }), limit: l.dim, spent: l.spent, cap: l.cap };
          this.sql.exec("UPDATE agents SET budget_refusal = ? WHERE name = ?", JSON.stringify(refusal), a.name);
        }
        this.killInTx(a, "limit", SWARM, `limit/${seq}/${a.name}`);
      }
    });
    this.settleWaiters();
    await this.flush();
    if (l.at.parent) await this.engine(l.at.parent);
  }

  private async wakeIfIdle(a: Row | null): Promise<void> {
    if (a && this.agent(a.name)?.state === "idle") await this.engine(a.name);
  }

  /** The turn engine (§1.9): what happens when a session idles or a descendant finishes. */
  private async engine(name: string): Promise<void> {
    const t = this.init_()!;
    const a = this.agent(name);
    if (!a || a.killing || a.closing || this.terminal(a)) {
      if (a && this.terminal(a) && a.parent && (this.returns(a) ? a.returned !== 1 : a.verdict === null)) await this.reportEnd(a);
      return;
    }
    // One prompt at a time: until its turn is seen, what arrives waits and nothing is judged.
    if (a.state !== "idle" || a.turn < a.prompted) return;
    const live = this.liveDescendants(a);
    let parentToWake: string | null = null;
    this.ctx.storage.transactionSync(() => {
      const seq = this.logOp("engine", { agent: a.name, turn: a.turn });
      const tag = `engine/${seq}`;
      // A remote child's report can land after the turn that spawned it: its parent reads it before being judged.
      const report = a.turn < t.limits.max_turns && a.stop_reason !== "cancelled" && this.unread(a).some((m) => m.kind === "result" && m.sender !== null && this.returns(this.agent(m.sender)!));
      if (a.parent && live.length === 0 && !report) {
        parentToWake = this.returns(a) ? null : a.parent;
        const result = (a.result ? JSON.parse(a.result) : { turn: a.turn, text: "", stop_reason: a.stop_reason ?? "unknown", checks: [] }) as TurnResult;
        if (a.stop_reason === "cancelled") return this.conclude(a, "failed", result, tag, []);
        const r = response(JSON.parse(a.criteria) as Criterion[], result);
        if (r.verdict !== "send_back") return this.conclude(a, r.verdict, result, tag, r.checks);
        if (a.send_backs < t.limits.send_back_rounds && a.turn < t.limits.max_turns) {
          const round = a.send_backs + 1;
          this.sql.exec("UPDATE agents SET send_backs = ? WHERE name = ?", round, a.name);
          const failed = r.failed.map((c) => ({ c, detail: r.checks.find((k) => k.name === `criterion:${c.id}`)?.detail ?? null }));
          const d = this.digestFor(a);
          this.sendPrompt(a, tag, { text: sendBackPrompt(d?.text ?? null, round, t.limits.send_back_rounds, failed), origin: { kind: "send_back", round }, ...(d ? { notices: d.notices } : {}) }, [
            { type: "validation", payload: { validator: "response", subject: { turn: result.turn }, verdict: "send_back", round, checks: r.checks } },
          ]);
          parentToWake = null;
          return;
        }
        return this.conclude(a, "escalate", result, tag, r.checks);
      }
      const unread = this.unread(a).filter((m) => m.kind === "result" || m.kind === "request").length;
      const pings = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM pings WHERE target = ? AND delivered = 0", a.name).one().n;
      if ((unread || pings) && a.turn < t.limits.max_turns) {
        const d = this.digestFor(a)!;
        this.sendPrompt(a, tag, { text: wakePrompt(d.text), origin: { kind: "wake", reason: unread ? "message" : "ping" }, notices: d.notices });
        return;
      }
      if ((unread || pings || live.length) && a.turn >= t.limits.max_turns) {
        // Unfinished with a verdict is a remote child only closing: its report runs this again.
        if (live.length && live.every((x) => x.verdict !== null)) return;
        const notice = { type: "swarm", payload: { kind: "limit", limit: "turns", scope: a.session, spent: a.turn, cap: t.limits.max_turns, action: "killed" } };
        this.emit(a, tag, [notice]);
        this.killInTx(a, "limit", SWARM, tag);
        return;
      }
      if (live.length) return;
      // A conversation root waits for the person's next message, a Stop, or its wall time.
      if (!a.parent && !a.conversation) {
        this.sql.exec("UPDATE agents SET closing = 1 WHERE name = ?", a.name);
        this.emit(a, tag, [{ type: "close_request", payload: { reason: "done", by: SWARM } }]);
      }
    });
    this.settleWaiters();
    await this.flush();
    if (parentToWake) await this.wakeIfIdle(this.agent(parentToWake));
  }

  private sendPrompt(a: Row, tag: string, prompt: EnginePrompt, before: { type: string; payload: unknown }[] = []): void {
    this.sql.exec("UPDATE agents SET prompted = ?, prompted_at = ?, prompt = ? WHERE name = ?", a.turn + 1, Date.now(), JSON.stringify(prompt), a.name);
    this.emit(a, tag, [...before, { type: "prompt", payload: prompt }]);
  }

  /** The last prompt will run no turn: its messages and pings are unread again, and its send-back uncounted. */
  private unsend(name: string): void {
    const raw = this.agent(name)!.prompt;
    if (!raw) return;
    const p = JSON.parse(raw) as EnginePrompt;
    for (const id of p.notices?.messages ?? []) this.sql.exec("UPDATE messages SET read_at = NULL WHERE id = ?", id);
    for (const id of p.notices?.pings ?? []) this.sql.exec("UPDATE pings SET delivered = 0 WHERE id = ?", id);
    this.sql.exec("UPDATE agents SET send_backs = send_backs - ?, prompt = NULL WHERE name = ?", p.origin.kind === "send_back" ? 1 : 0, name);
  }

  /** A child's final verdict: the validation, the result message to its parent (a repo-backed child's waits for reportEnd), and its close. */
  private conclude(a: Row, verdict: "accept" | "accept_unchecked" | "escalate" | "failed", result: TurnResult, tag: string, checks: { name: string; ok: boolean; detail: string | null }[]): void {
    const parent = this.agent(a.parent)!;
    this.sql.exec("UPDATE agents SET verdict = ?, closing = 1, last_progress_at = ? WHERE name = ?", verdict, Date.now(), a.name);
    const validation = verdict === "failed" ? [] : [{ type: "validation", payload: { validator: "response", subject: { turn: result.turn }, verdict, round: a.send_backs || null, checks } }];
    this.emit(a, `${tag}/v`, validation);
    if (!this.returns(a)) this.deliver({
      from: agentParty(a),
      sender: a,
      to: "parent",
      receivers: [parent],
      kind: "result",
      text: result.text,
      files: [],
      data: { verdict, rounds: a.send_backs, turn: result.turn },
      label: null,
      call: null,
      ttl_s: null,
      causation: null,
      tag: `${tag}/result`,
    });
    const reason: CloseReason = verdict === "escalate" ? "escalated" : verdict === "failed" ? "failed" : "accepted";
    this.emit(a, `${tag}/close`, [{ type: "close_request", payload: { reason, by: { kind: "validator", validator: "response" } } }]);
  }

  /**
   * A child's last report to its parent: one that ended without a verdict, or a repo-backed one,
   * whose result was held until its work was settled. It does not wake the parent: the caller does.
   */
  private async reportEnd(a: Row): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const fresh = this.agent(a.name)!;
      const held = this.returns(fresh);
      if (held ? fresh.returned === 1 : fresh.verdict !== null) return;
      const verdict = fresh.verdict ?? (fresh.killing || fresh.state === "cancelled" ? "killed" : "failed");
      this.sql.exec("UPDATE agents SET verdict = ?, returned = ? WHERE name = ?", verdict, !held ? 0 : this.terminal(fresh) ? 1 : 2, a.name);
      const seq = this.logOp("ended", { agent: a.name, verdict });
      const result = (fresh.result ? JSON.parse(fresh.result) : { text: "" }) as TurnResult;
      const refusal = fresh.budget_refusal ? (JSON.parse(fresh.budget_refusal) as BudgetRefusal) : null;
      const work = held || fresh.state === "failed" ? this.workText(this.agent(a.name)!) : null;
      const answer = refusal ? [budgetRefusalText(refusal), result.text].filter(Boolean).join("\n\n") : result.text || (this.terminal(fresh) && (held || !work) ? `${a.name} ended ${fresh.state}` : "");
      this.deliver({ from: agentParty(fresh), sender: held ? fresh : null, log: false, to: "parent", receivers: [this.agent(a.parent)!], kind: "result", text: [work, answer].filter(Boolean).join("\n"), files: [], data: { verdict, rounds: fresh.send_backs, ...(result.turn ? { turn: result.turn } : {}), ...(refusal ? { budget_refusal: refusal } : {}) }, label: null, call: null, ttl_s: null, causation: null, tag: `ended/${seq}` });
    });
    this.settleWaiters();
    await this.flush();
  }

  /** The digest for `a`'s next prompt; marks what it shows read and delivered. */
  private digestFor(a: Row): { text: string; notices: { pings: number[]; messages: string[] } } | null {
    const t = this.init_()!;
    const pings = this.sql.exec<{ id: number; from_party: string; note: string }>("SELECT id, from_party, note FROM pings WHERE target = ? AND delivered = 0 ORDER BY id", a.name).toArray();
    const msgs = this.unread(a);
    if (!pings.length && !msgs.length) return null;
    const budget = Math.floor((((t.context_window ?? CONTEXT_FALLBACK_TOKENS) * t.limits.coordination_budget_pct) / 100) * BYTES_PER_TOKEN);
    const d = digest(
      pings.map((p): DigestPing => ({ seq: p.id, from: JSON.parse(p.from_party) as Party, note: p.note })),
      msgs.map((m): DigestMessage => ({ id: m.id, from: JSON.parse(m.from_party) as Party, kind: m.kind, text: m.text, files: JSON.parse(m.files) as string[], label: m.label === "flagged" ? "flagged" : null })),
      this.expiredCount(a),
      budget,
    );
    for (const id of d.pings) this.sql.exec("UPDATE pings SET delivered = 1 WHERE id = ?", id);
    for (const id of d.messages) this.sql.exec("UPDATE messages SET read_at = ? WHERE id = ?", Date.now(), id);
    return { text: d.text, notices: { pings: d.pings, messages: d.messages } };
  }

  // ---------- the clock: stuck, wall time, start timeout, outbox retry ----------

  async alarm(): Promise<void> {
    for (const key of this.alarms.due(Date.now())) await (key === "own" ? this.ownAlarm() : this.repl.onAlarm());
  }

  private async ownAlarm(): Promise<void> {
    try {
      const t = this.init_();
      if (!t) return;
      await this.flush();
      const now = Date.now();
      const stuck: Row[] = [];
      const walls: { at: Row; spent: number; cap: number }[] = [];
      const unstarted: Row[] = [];
      const unseen: Row[] = [];
      // Woken once each, after every report and ping: a node refuses a second prompt during a turn.
      const wake = new Set<string>();
      for (const a of this.all()) {
        if (!this.returns(a) || a.returned !== 0) continue;
        const silent = (a.closing || a.killing) && now - (a.last_progress_at ?? a.created_at) >= RETURN_TIMEOUT_MS;
        // A terminal one still unreported: a crash fell between the fold and the engine.
        if (!this.terminal(a) && !silent) continue;
        await this.reportEnd(a);
        for (const x of this.chain(a).slice(1)) wake.add(x.name);
      }
      for (const a of this.all()) {
        if (!this.live(a)) continue;
        const cap = (JSON.parse(a.budget) as Budget).wall_ms;
        if (cap !== null && a.started_at !== null && now - a.started_at >= cap) walls.push({ at: a, spent: now - a.started_at, cap });
        if (a.state === "queued" && now - a.created_at >= START_TIMEOUT_MS) unstarted.push(a);
        if (a.state === "idle" && a.turn < a.prompted && now - a.prompted_at! >= START_TIMEOUT_MS) unseen.push(a);
        const waiting = this.sql.exec("SELECT 1 FROM waits WHERE waiter = ?", a.name).toArray().length > 0;
        if (a.state === "running" && !waiting && a.pending_approvals === 0 && a.stuck_since === null && a.last_progress_at !== null && now - a.last_progress_at >= t.limits.stuck_after_ms) stuck.push(a);
      }
      for (const a of stuck) {
        this.ctx.storage.transactionSync(() => {
          const seq = this.logOp("stuck", { agent: a.name });
          const parent = this.agent(a.parent);
          this.sql.exec("UPDATE agents SET stuck_since = ? WHERE name = ?", now, a.name);
          const notice = { type: "swarm", payload: { kind: "stuck", agent: a.name, idle_ms: now - a.last_progress_at!, pinged: parent?.name ?? null } };
          this.emit(a, `stuck/${seq}`, [notice]);
          if (a.session !== t.root) this.emit(t.root, `stuck/${seq}`, [notice]);
          if (parent) this.pingInTx(parent, SWARM, `${a.name} has made no progress for ${Math.round((now - a.last_progress_at!) / 1000)} s. Check on it, or cancel it.`, "stuck", `stuck/${seq}`);
        });
        if (a.parent) wake.add(a.parent);
      }
      // A prompt the log still waits on (its machine is offline) stays; one it does not, refused or lost in a promotion, is sent again.
      for (const a of unseen) {
        if (await session(this.env, a.session).promptPending().catch(() => true)) {
          this.sql.exec("UPDATE agents SET prompted_at = ? WHERE name = ?", now, a.name);
          continue;
        }
        this.ctx.storage.transactionSync(() => {
          this.unsend(a.name);
          this.sql.exec("UPDATE agents SET prompted = 0 WHERE name = ?", a.name);
        });
        wake.add(a.name);
      }
      for (const name of wake) await this.wakeIfIdle(this.agent(name));
      for (const w of walls) if (!this.agent(w.at.name)!.killing) await this.limitKill({ at: w.at, dim: "wall_ms", spent: w.spent, cap: w.cap });
      for (const a of unstarted) {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("UPDATE agents SET killing = 1, last_progress_at = ? WHERE name = ?", now, a.name);
          this.queue(a.session, { kind: "end_unstarted", state: "failed", detail: "node_offline" });
          this.emit(a, "node-offline", [{ type: "close_request", payload: { reason: "failed", by: SWARM } }]);
        });
      }
      await this.flush();
      this.settleWaiters();
      if (this.all().some((a) => this.live(a) || (this.returns(a) && a.returned === 0)) || this.sql.exec("SELECT 1 FROM outbox LIMIT 1").toArray().length) this.alarms.set("own", Date.now() + ALARM_EVERY_MS);
    } finally {
      this.repl.commit(null);
    }
  }

  // ---------- views ----------

  private topicsRegistered = new Set<string>();

  /** A topic object joins the user's object registry before its first write, so replication carries it. */
  private async registerTopic(root: string, name: string): Promise<void> {
    const id = `topic:${root.slice(root.indexOf(":") + 1)}:${name}`;
    if (this.topicsRegistered.has(id)) return;
    await user(this.env).registerObject(id, "TopicDO");
    this.topicsRegistered.add(id);
  }

  /**
   * A node's budget lease for this tree (§1.13 f). Reports are absolute: `spent` is the node's
   * lifetime spend for the tree, counted as at least the model calls already charged to its
   * agents here, so a return never gives back what the gateway charged; `want` zero returns
   * everything granted and not spent (its last session of the tree ended). A grant is at most half
   * of what no lease holds, so the leases together never pass the tree's cap.
   */
  lease(from: NodeId, want: LeaseAmount, spent: LeaseAmount): BudgetLease | null {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    const leaseId = `ls_${ulid()}`;
    try {
      const t = this.init_();
      if (!t || !this.sql.exec("SELECT 1 FROM agents WHERE coalesce(node, ?) = ?", t.node, from).toArray().length) return null;
      return this.ctx.storage.transactionSync(() => {
        this.sql.exec("INSERT INTO leases(node) VALUES (?) ON CONFLICT(node) DO NOTHING", from);
        const charged = this.sql
          .exec<{ tokens: number; nanousd: number }>("SELECT coalesce(sum(tokens), 0) AS tokens, coalesce(sum(nanousd), 0) AS nanousd FROM agents WHERE coalesce(node, ?) = ?", t.node, from)
          .one();
        this.sql.exec(
          "UPDATE leases SET spent_tokens = max(spent_tokens, ?, ?), spent_nanousd = max(spent_nanousd, ?, ?) WHERE node = ?",
          spent.tokens,
          charged.tokens,
          spent.nanousd,
          charged.nanousd,
          from,
        );
        if (want.tokens === 0 && want.nanousd === 0) {
          this.sql.exec("UPDATE leases SET returned_tokens = max(returned_tokens, granted_tokens - spent_tokens), returned_nanousd = max(returned_nanousd, granted_nanousd - spent_nanousd) WHERE node = ?", from);
        }
        const held = this.sql
          .exec<{ tokens: number; nanousd: number }>("SELECT coalesce(sum(granted_tokens - returned_tokens), 0) AS tokens, coalesce(sum(granted_nanousd - returned_nanousd), 0) AS nanousd FROM leases")
          .one();
        const cap = t.limits.budget;
        const grant = (dim: "tokens" | "nanousd") => (cap[dim] === null ? want[dim] : Math.max(0, Math.min(want[dim], Math.floor((cap[dim]! - held[dim]) / 2))));
        const g: LeaseAmount = { tokens: grant("tokens"), nanousd: grant("nanousd") };
        this.sql.exec("UPDATE leases SET granted_tokens = granted_tokens + ?, granted_nanousd = granted_nanousd + ? WHERE node = ?", g.tokens, g.nanousd, from);
        const total = this.sql.exec<{ tokens: number; nanousd: number }>("SELECT granted_tokens - returned_tokens AS tokens, granted_nanousd - returned_nanousd AS nanousd FROM leases WHERE node = ?", from).one();
        this.logOp("lease", { node: from, want, spent, grant: g, lease_id: leaseId });
        return { grant: g, total_granted: { tokens: total.tokens, nanousd: total.nanousd }, lease_id: leaseId };
      });
    } finally {
      this.repl.commit(resend("lease", { from, want, spent }, leaseId));
    }
  }

  view(): TreeView | null {
    const t = this.init_();
    if (!t) return null;
    const rows = this.all();
    const out: TreeAgent[] = [];
    const walk = (r: Row) => {
      out.push({
        ...this.status(r),
        parent: r.parent,
        profile: r.profile as never,
        workspace: r.workspace,
        pending_approvals: r.pending_approvals,
        last_progress_at: r.last_progress_at ? iso(r.last_progress_at) : iso(r.created_at),
        native_subagents: r.native_subagents,
      });
      for (const c of rows.filter((x) => x.parent === r.name)) walk(c);
    };
    const root = rows.find((r) => r.parent === null);
    if (root) walk(root);
    const waits = this.sql.exec<{ waiter: AgentName; target: AgentName; kind: "wait" | "inbox"; since: number }>("SELECT * FROM waits ORDER BY since").toArray();
    return {
      root: t.root,
      floor: t.floor,
      limits: t.limits,
      ...(t.api_helpers ? { api_helpers: t.api_helpers } : {}),
      spent: root ? { tokens: root.sub_tokens, nanousd: this.capped(root).subtree.nanousd, wall_ms: root.started_at ? Date.now() - root.started_at : 0 } : { tokens: 0, nanousd: 0, wall_ms: 0 },
      agents: out,
      waits: waits.map((w) => ({ from: w.waiter, to: w.target, kind: w.kind, since: iso(w.since) })),
    };
  }

  async boardView() {
    return board(this.env, this.init_()!.root).view();
  }

  /** Live trees of an inbound endpoint count against its cap. */
  isLive(): boolean {
    const root = this.agent("root");
    return !!root && !this.terminal(root);
  }

  rootStatus(): { state: string; result: string | null; verdict: string | null } | null {
    const root = this.agent("root");
    if (!root) return null;
    return { state: root.state, result: root.result ? (JSON.parse(root.result) as TurnResult).text : null, verdict: root.verdict };
  }
}

function renderBoard(v: { version: number; tasks: { id: string; title: string; status: string; claimed_by: string | null; note: string; label: string | null }[]; decisions: { key: string; text: string; by: string }[]; contracts: { name: string; body: string; version: number }[] }): string {
  const lines = [`board version ${v.version}`];
  for (const t of v.tasks) lines.push(`task ${t.id} [${t.status}]${t.claimed_by ? ` claimed by ${t.claimed_by}` : ""}: ${t.title}${t.note ? ` (${t.note})` : ""}${t.label ? " [flagged]" : ""}`);
  for (const d of v.decisions) lines.push(`decision ${d.key} by ${d.by}: ${d.text}`);
  for (const c of v.contracts) lines.push(`contract ${c.name} v${c.version}: ${c.body}`);
  return lines.join("\n");
}

type Op = (s: SwarmDO, me: Row, call: string, args: never, fork: ForkRef | null) => Promise<Reply>;
const board_ = (op: BoardWrite["op"]): Op => async (s, me, call, a: never) => {
  const args = a as Record<string, unknown>;
  const w = { op, ...args, files: (args.files as string[] | null) ?? [], expect_version: (args.expect_version as number | null) ?? null } as unknown as BoardWrite;
  const texts = [args.title, args.note, args.text, args.body].filter((x): x is string => typeof x === "string");
  return s.boardWrite(me, call, w, texts);
};

const OPS: Record<ToolName, Op> = {
  agents__catalog: (s, me) => s.agentsCatalog(me),
  agents__spawn: (s, me, call, a, fork) => s.spawn(me, call, a, fork),
  agents__wait: (s, me, call, a) => s.agentsWait(me, call, a),
  agents__status: (s, me, call, a) => s.agentsStatus(me, call, a),
  agents__cancel: (s, me, call, a) => s.agentsCancel(me, call, a),
  agents__send: (s, me, call, a) => s.agentsSend(me, call, a),
  agents__inbox: (s, me, call, a) => s.agentsInbox(me, call, a),
  agents__ping: (s, me, call, a) => s.agentsPing(me, call, a),
  board__list: (s, me) => s.boardList(me),
  board__add: board_("add"),
  board__claim: board_("claim"),
  board__release: board_("release"),
  board__update: board_("update"),
  board__decide: board_("decide"),
  board__contract: board_("contract"),
  topic__subscribe: (s, me, call, a) => s.topicSubscribe(me, call, a),
  topic__publish: (s, me, call, a) => s.publish(me, call, a),
  a2a__call: (s, me, call, a) => s.a2aCall(me, call, a),
  a2a__reply: (s, me, call, a) => s.a2aReply(me, call, a),
};

function budgetRefusalText(refusal: BudgetRefusal): string {
  const scope = refusal.scope === "tree" ? "shared task allowance" : "session budget";
  const amount = refusal.limit === "nanousd" && refusal.cap !== null && refusal.spent !== null ? ` ($${(refusal.spent / 1e9).toFixed(4)} used of $${(refusal.cap / 1e9).toFixed(2)})` : "";
  return `Model request stopped because the ${scope}${amount} could not cover the next request reserve. Reason: ${refusal.reason}. This is a budget refusal, not evidence of a missing provider key. Do not raise the human-set limit automatically.`;
}
