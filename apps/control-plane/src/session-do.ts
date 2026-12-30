import type {
  AckEntry,
  Actor,
  AgentName,
  AgentSetup,
  PromptOrigin,
  TreeRef,
  ApprovalRequest,
  DecideRequest,
  DeviceId,
  Epoch,
  Event,
  EventId,
  EventsPage,
  HarnessId,
  NodeEvent,
  NodeId,
  NodeAllow,
  ModelSource,
  NodeSeq,
  OnOffline,
  PlacementPayload,
  RejectReason,
  RepoRef,
  Seq,
  SessionId,
  Effort,
  Job,
  RegistrySnapshot,
  RegistryVersion,
  SendMessageRequest,
  SessionSummary,
} from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import { nodeBatchViolation, originOf } from "./allow.ts";
import { node, swarm, user, type Env } from "./env.ts";
import { loginOf, speaksLogin } from "./logins.ts";
import { needOf, place, type Need } from "./placement.ts";
import { snapshotOf } from "./registry-do.ts";
import { EMPTY, isTerminal, step, type Fold } from "./summary.ts";
import { Alarms, ReadOnlyError, Repl, migrateReplicated, resend } from "./repl/hooks.ts";
import { closedSocket, fail, iso, Meta, sha256Hex, STREAM_CLOSE, type Failure } from "./util.ts";

const SCHEMA = [
  [
    `CREATE TABLE events(seq INTEGER PRIMARY KEY, eid TEXT NOT NULL UNIQUE, v INTEGER, ts TEXT, epoch INTEGER,
       actor TEXT, origin TEXT, type TEXT, payload TEXT, body_sha256 TEXT, causation_id TEXT, node_seq INTEGER)`,
    "CREATE INDEX events_origin_node_seq ON events(origin, node_seq)",
  ],
  // M2 keeps `effort` and `registry_version` in meta.info and the snapshot in meta.registry; an M1 session reads as effort null, registry 0.
  [],
  // M4: delivery cursors are deployment-local; a replica that becomes primary re-derives them (§1.3).
  [
    `INSERT INTO local_meta(key, value) SELECT key, value FROM meta WHERE key IN ('kicked_seq', 'pushed_seq', 'backoff_ms')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    "DELETE FROM meta WHERE key IN ('kicked_seq', 'pushed_seq', 'backoff_ms')",
  ],
];

const EPOCH = 16 as Epoch;
const END_REMOVED = "end/node_removed";
const COMMANDS = "('prompt','approval','cancel_request','close_request')";
/** Event types SwarmDO folds into a tree (spend, turns, results, approvals, what came of the work). */
const PROGRESS = "('model_call','status','result','approval_request','approval','tool_call','workspace','error','placement')";
const FRAME_BUDGET = 512 << 10;
const MAX_PAGE = 1000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** How long after a session ends its machine may still use git as it: a late push. */
const GIT_AFTER_END_MS = 24 * 60 * 60_000;

export interface InitArgs {
  session: SessionId;
  node: NodeId;
  harness: HarnessId;
  model: string;
  /** Absent in a create request an M1 build stored and an M2 build retries. */
  effort?: Effort | null;
  registry?: RegistrySnapshot;
  repo: RepoRef;
  prompt: string;
  device: DeviceId;
  created_at: string;
  /** M3: the session's place in its tree, the setup its node needs, and who wrote the first prompt. */
  tree?: TreeRef;
  agent?: AgentSetup;
  prompt_actor?: Actor;
  prompt_origin?: PromptOrigin;
  /** An inbound A2A message the validator rejected: these events and `failed`, never a job. */
  rejected?: CpDraft[];
  /** M4: the control plane chose the node (§1.6); written as the `placement` event after `epoch`. */
  placement?: PlacementPayload;
  /** M4: what happens while the node is offline; absent in an M3 create (wait). */
  on_offline?: OnOffline;
  move_after_ms?: number;
  /** M4: the tree's machine allow-list, where a move may go; absent is this node only. */
  allowed?: NodeAllow;
  /** M5.1: a conversation root's limits, for its summary and its messages; absent for any other session. */
  conversation?: { max_turns: number; wall_ms: number };
  /** M5.2: what the create request named; absent is the gateway. Only a login reaches the job. */
  source?: ModelSource;
}

type Info = Omit<InitArgs, "prompt" | "device" | "registry" | "prompt_actor" | "prompt_origin" | "placement" | "rejected"> & { registry_version: number };

/** What SessionDO tells its tree about each new event (M3 §1.9). */
export interface ProgressItem {
  seq: number;
  ts: string;
  type: string;
  payload: Record<string, unknown>;
}

/** A control-plane event appended by SwarmDO: `rest` makes its eid, so a retry appends nothing twice. */
export interface CpDraft {
  rest: string;
  type: string;
  payload: unknown;
  actor?: Actor;
  causation_id?: EventId | null;
}

export type AppendResult = { ok: true; acks: AckEntry[] } | { ok: false; reject: RejectReason };
export type JobFrame = { seq: Seq; eid: EventId; body: Job };

/** An event before the log places it: everything but `seq`, `epoch` and `session`. */
type Draft = Omit<NodeEvent, "v"> & { sha: string };

type Row = {
  seq: number;
  eid: string;
  v: number;
  ts: string;
  epoch: number;
  actor: string;
  type: string;
  payload: string;
  body_sha256: string;
  causation_id: string | null;
  node_seq: number | null;
};

async function draft(e: Omit<NodeEvent, "v">): Promise<Draft> {
  const body = { v: 1, eid: e.eid, ts: e.ts, actor: e.actor, causation_id: e.causation_id, node_seq: e.node_seq, type: e.type, payload: e.payload };
  return { ...e, sha: await sha256Hex(JSON.stringify(body)) } as Draft;
}

function cpEvent(session: SessionId, rest: string, actor: Actor, body: Pick<Event, "type" | "payload">, causation_id: EventId | null = null) {
  return draft({ eid: `cp/${session.slice("session:".length)}/${rest}` as EventId, ts: iso(), actor, causation_id, node_seq: null, ...body } as Omit<NodeEvent, "v">);
}

function frames(events: Event[]): string[] {
  const out: string[] = [];
  let batch: Event[] = [];
  let size = 0;
  for (const e of events) {
    const n = JSON.stringify(e).length;
    if (batch.length && size + n > FRAME_BUDGET) {
      out.push(JSON.stringify({ t: "events", events: batch }));
      batch = [];
      size = 0;
    }
    batch.push(e);
    size += n;
  }
  if (batch.length) out.push(JSON.stringify({ t: "events", events: batch }));
  return out;
}

/** One session's event log, the only authority for its commands (§1.4). */
export class SessionDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private alarms: Alarms;
  private repl: Repl;
  private meta: Meta;
  private local: Meta;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.alarms = new Alarms(ctx);
    this.repl = new Repl(ctx, env, "SessionDO", this.alarms);
    this.meta = new Meta(this.sql);
    this.local = new Meta(this.sql, "local_meta");
    migrateReplicated(this.sql, SCHEMA, "SessionDO");
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private info(): Info | null {
    const raw = this.meta.get("info");
    return raw ? (JSON.parse(raw) as Info) : null;
  }

  private fold(): Fold {
    const raw = this.meta.get("view");
    return raw ? { ...EMPTY, ...(JSON.parse(raw) as Partial<Fold>) } : EMPTY;
  }

  /** The registry as it was when the session was created; an M1 session ran with none. */
  private async registry(): Promise<RegistrySnapshot> {
    const raw = this.meta.get("registry");
    return raw ? (JSON.parse(raw) as RegistrySnapshot) : snapshotOf(0 as RegistryVersion, []);
  }

  private toEvent(r: Row, session: SessionId): Event {
    return {
      v: r.v,
      seq: r.seq as Seq,
      eid: r.eid as EventId,
      ts: r.ts,
      epoch: r.epoch,
      session,
      actor: JSON.parse(r.actor) as Actor,
      causation_id: r.causation_id as EventId | null,
      node_seq: r.node_seq,
      type: r.type,
      payload: JSON.parse(r.payload),
    } as Event;
  }

  private seqOf(eid: string): { seq: Seq; sha: string } | null {
    const r = this.sql.exec<{ seq: number; body_sha256: string }>("SELECT seq, body_sha256 FROM events WHERE eid = ?", eid).toArray()[0];
    return r ? { seq: r.seq as Seq, sha: r.body_sha256 } : null;
  }

  /** Appends the drafts not already in the log. Synchronous, so it runs inside one transaction. */
  private write(session: SessionId, drafts: Draft[]): { seqs: Seq[]; fresh: Event[] } {
    let fold = this.fold();
    const epoch = this.meta.num("epoch");
    const seqs: Seq[] = [];
    const fresh: Event[] = [];
    for (const d of drafts) {
      const existing = this.seqOf(d.eid);
      if (existing) {
        seqs.push(existing.seq);
        continue;
      }
      const seq = (fold.last_seq + 1) as Seq;
      this.sql.exec(
        "INSERT INTO events VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        seq,
        d.eid,
        d.ts,
        epoch,
        JSON.stringify(d.actor),
        originOf(d.eid),
        d.type,
        JSON.stringify(d.payload),
        d.sha,
        d.causation_id,
        d.node_seq,
      );
      const event = { v: 1, seq, eid: d.eid, ts: d.ts, epoch, session, actor: d.actor, causation_id: d.causation_id, node_seq: d.node_seq, type: d.type, payload: d.payload } as Event;
      fold = step(fold, event);
      seqs.push(seq);
      fresh.push(event);
    }
    this.meta.set("view", JSON.stringify(fold));
    return { seqs, fresh };
  }

  /** Sends new events to stream subscribers and schedules the kick and summary push. */
  private async published(fresh: Event[]): Promise<void> {
    if (!fresh.length) return;
    for (const frame of frames(fresh)) {
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(frame);
        } catch {
          // A closing socket; its client reconnects with `after`.
        }
      }
    }
    this.alarms.set("own", Date.now());
  }

  async init(a: InitArgs): Promise<SessionSummary> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      const opening = a.rejected
        ? [
            ...a.rejected.map((d) => cpEvent(a.session, d.rest, d.actor ?? { kind: "control_plane" }, { type: d.type, payload: d.payload } as Pick<Event, "type" | "payload">)),
            cpEvent(a.session, "rejected", { kind: "control_plane" }, { type: "status", payload: { state: "failed", detail: "rejected by the communication validator" } }),
          ]
        : null;
      const placement = a.placement ? [cpEvent(a.session, "placement/0", { kind: "control_plane" }, { type: "placement", payload: a.placement } as Pick<Event, "type" | "payload">)] : [];
      const drafts = await Promise.all(opening ? [cpEvent(a.session, `epoch/${EPOCH}`, { kind: "control_plane" }, { type: "epoch", payload: { epoch: EPOCH, primary: a.node } }), ...opening] as Promise<Draft>[] : [
        cpEvent(a.session, `epoch/${EPOCH}`, { kind: "control_plane" }, { type: "epoch", payload: { epoch: EPOCH, primary: a.node } }),
        ...placement,
        cpEvent(a.session, "prompt", a.prompt_actor ?? { kind: "user", device: a.device }, { type: "prompt", payload: a.prompt_origin ? { text: a.prompt, origin: a.prompt_origin } : { text: a.prompt } } as Pick<Event, "type" | "payload">),
        cpEvent(a.session, "queued", { kind: "control_plane" }, { type: "status", payload: { state: "queued" } }),
      ] as Promise<Draft>[]);
      const { fresh } = this.ctx.storage.transactionSync(() => {
        if (!this.info()) {
          const { prompt: _p, device: _d, registry, prompt_actor: _pa, prompt_origin: _po, rejected: _r, placement: _pl, ...rest } = a;
          const info: Info = { ...rest, effort: rest.effort ?? null, registry_version: registry?.version ?? 0 };
          this.meta.set("info", JSON.stringify(info));
          if (registry) this.meta.set("registry", JSON.stringify(registry));
          this.meta.set("epoch", EPOCH);
        }
        return this.write(a.session, drafts);
      });
      await this.published(fresh);
      this.armMove();
      return this.summary()!;
    } finally {
      this.repl.commit(null);
    }
  }

  summary(): SessionSummary | null {
    const info = this.info();
    if (!info) return null;
    const f = this.fold();
    return {
      session: info.session,
      title: f.title,
      state: f.state ?? "queued",
      node: info.node,
      harness: info.harness,
      model: info.model,
      created_at: info.created_at,
      updated_at: f.updated_at || info.created_at,
      last_seq: f.last_seq as Seq,
      pending_approvals: f.pending.length,
      effort: info.effort ?? null,
      registry_version: (info.registry_version ?? 0) as RegistryVersion,
      spend_nanousd: f.spend_nanousd,
      source: info.source ?? null,
      ...(info.tree ? { tree: info.tree } : {}),
      ...(info.conversation
        ? { conversation: { turn: this.turns(), max_turns: info.conversation.max_turns, ends_at: iso(Date.parse(info.created_at) + info.conversation.wall_ms) } }
        : {}),
    };
  }

  /** Turns run or still to come: every prompt is one, except one the node refused. */
  private turns(): number {
    return this.sql
      .exec<{ n: number }>(
        `SELECT count(*) AS n FROM events WHERE type = 'prompt' AND seq NOT IN
           (SELECT ifnull(json_extract(payload, '$.raw.seq'), 0) FROM events WHERE type = 'error' AND json_extract(payload, '$.where') = 'node.job')`,
      )
      .one().n;
  }

  /** A prompt the node has neither answered with `idle` nor refused: the turn it starts is under way or still to come. */
  promptPending(): boolean {
    const r = this.sql
      .exec<{ p: number | null; i: number | null; x: number | null }>(
        `SELECT (SELECT max(seq) FROM events WHERE type = 'prompt') AS p,
           (SELECT max(seq) FROM events WHERE type = 'status' AND json_extract(payload, '$.state') = 'idle') AS i,
           (SELECT max(json_extract(payload, '$.raw.seq')) FROM events WHERE type = 'error' AND json_extract(payload, '$.where') = 'node.job') AS x`,
      )
      .one();
    return (r.p ?? 0) > Math.max(r.i ?? 0, r.x ?? 0);
  }

  /** The node refused the job at `seq`. A first prompt that never ran ends its session by other means. */
  async jobRefused(seq: number, reason: string): Promise<void> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      if (this.sql.exec("SELECT 1 FROM events WHERE seq = ? AND type = 'prompt' AND seq > (SELECT min(seq) FROM events WHERE type = 'prompt')", seq).toArray().length === 0) return;
      await this.appendCp([{ rest: `refused/${seq}`, type: "error", payload: { where: "node.job", message: `the machine refused this turn: ${reason}`, raw: { seq } } }]);
    } finally {
      this.repl.commit(null);
    }
  }

  private closeRequested(): boolean {
    return this.sql.exec("SELECT 1 FROM events WHERE type = 'close_request' LIMIT 1").toArray().length > 0;
  }

  /**
   * `POST …/messages` (docs/M5.1-PLAN.md §1.3): the person's next turn of a conversation, accepted
   * only while the root is idle with no live descendants, so at most one is stored per turn. The
   * client_request_id is the event's id: a repeat answers the stored seq, whatever its text.
   */
  async message(device: DeviceId, req: SendMessageRequest): Promise<{ seq: Seq } | Failure> {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      const info = this.info();
      if (!info) return fail(404, { error: "not_found" });
      const event = await cpEvent(info.session, `user/msg/${req.client_request_id}`, { kind: "user", device }, { type: "prompt", payload: { text: req.text, origin: { kind: "human" } } } as Pick<Event, "type" | "payload">);
      const stored = this.seqOf(event.eid);
      if (stored) return { seq: stored.seq };
      if (!info.conversation || !info.tree || info.tree.parent !== null) return fail(409, { error: "not_conversation" });
      const tree = await swarm(this.env, info.tree.root).conversationOf(info.session);
      if (!tree.conversation) return fail(409, { error: "not_conversation" });
      const result = this.ctx.storage.transactionSync((): { seq: Seq; fresh: Event[] } | Failure => {
        const prior = this.seqOf(event.eid);
        if (prior) return { seq: prior.seq, fresh: [] };
        const state = this.fold().state;
        if (isTerminal(state) || this.closeRequested()) return fail(409, { error: "session_ended" });
        if (state !== "idle" || this.promptPending()) return fail(409, { error: "busy", why: "turn" });
        if (tree.live_descendants > 0) return fail(409, { error: "busy", why: "descendants" });
        if (this.turns() >= info.conversation!.max_turns) return fail(409, { error: "turn_limit", max_turns: info.conversation!.max_turns });
        const { seqs, fresh } = this.write(info.session, [event]);
        return { seq: seqs[0]!, fresh };
      });
      if ("error" in result) return result;
      await this.published(result.fresh);
      return { seq: result.seq };
    } finally {
      this.repl.commit(resend("message", { device, req }, req.client_request_id));
    }
  }

  tree(): { tree: TreeRef; node: NodeId } | null {
    const info = this.info();
    return info?.tree ? { tree: info.tree, node: info.node } : null;
  }

  /**
   * The machine and repo git requests under this session's ulid must match; null when it has no
   * repo remote, and 24 h after it first ended. Not `updated_at`: an ended session still takes appends.
   */
  gitRepo(): { node: NodeId; repo: string } | null {
    const info = this.info();
    if (info?.repo.provider !== "remote") return null;
    const ended = this.sql.exec<{ ts: string }>("SELECT ts FROM events WHERE type = 'status' AND json_extract(payload, '$.state') IN ('done','failed','cancelled') ORDER BY seq LIMIT 1").toArray()[0];
    if (ended && !(Date.now() - Date.parse(ended.ts) < GIT_AFTER_END_MS)) return null;
    return { node: info.node, repo: info.repo.repo };
  }

  /**
   * Appends control-plane events (M3: spawn, messages, pings, validations, board ops, swarm
   * notices, close requests, prompts of later turns). Idempotent by `rest`. A prompt is left out
   * while another is pending, because a node refuses one during a turn; false says so. Nothing is
   * written when `only` is false in the writing transaction.
   */
  async appendCp(drafts: CpDraft[]): Promise<boolean> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      return await this.writeCp(drafts);
    } finally {
      this.repl.commit(resend("appendCp", { drafts }, drafts.map((d) => d.rest).join(" ")));
    }
  }

  /** `appendCp` without the commit, for a caller that logs its own command. */
  private async writeCp(drafts: CpDraft[], only?: () => boolean): Promise<boolean> {
    const info = this.info();
    if (!info) return true;
    const built = await Promise.all(drafts.map((d) => cpEvent(info.session, d.rest, d.actor ?? { kind: "control_plane" }, { type: d.type, payload: d.payload } as Pick<Event, "type" | "payload">, d.causation_id ?? null)));
    let held = false;
    const { fresh } = this.ctx.storage.transactionSync(() => {
      if (only && !only()) return { fresh: [] };
      const pending = this.promptPending();
      return this.write(info.session, built.filter((e, i) => {
        if (drafts[i]!.type !== "prompt" || !pending || this.seqOf(e.eid)) return true;
        held = true;
        return false;
      }));
    });
    await this.published(fresh);
    return !held;
  }

  /**
   * The control plane ends a session no node has accepted (M3 §1.5): `status` before any
   * `starting`. False once a node wrote `starting` or the session is terminal. Logged as this
   * method, not as its append, so a resend on a new primary asks that again.
   */
  async endUnstarted(state: "cancelled" | "failed", detail: string): Promise<boolean> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      const info = this.info();
      if (!info) return false;
      let ended = false;
      // Asked in the writing transaction: a node or a removal can end or start it during the digest.
      await this.writeCp([{ rest: `end/${state}`, type: "status", payload: { state, detail } }], () => {
        const started = this.sql.exec("SELECT 1 FROM events WHERE type = 'status' AND json_extract(payload, '$.state') != 'queued' LIMIT 1").toArray().length > 0;
        return (ended = !started && !isTerminal(this.fold().state));
      });
      return ended;
    } finally {
      this.repl.commit(resend("endUnstarted", { state, detail }, `end/${state}`));
    }
  }

  /**
   * The machine was removed: the session fails, queued or running, unless it already ended or left
   * it. Logged as this method, not as its append, so a resend on a new primary asks that again.
   */
  async nodeRemoved(gone: NodeId): Promise<void> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      await this.writeCp([{ rest: END_REMOVED, type: "status", payload: { state: "failed", detail: "node_removed" } }], () => this.info()?.node === gone && !isTerminal(this.fold().state));
    } finally {
      this.repl.commit(resend("nodeRemoved", { gone }, END_REMOVED));
    }
  }

  async append(from: NodeId, events: NodeEvent[]): Promise<AppendResult> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      const info = this.info();
      if (!info) return { ok: false, reject: { reason: "forbidden", eid: null } };
      const violation = nodeBatchViolation(info, from, events);
      if (violation) return { ok: false, reject: { reason: "forbidden", eid: violation.eid } };
      const drafts = await Promise.all(events.map(({ v: _v, ...e }) => draft(e)));
      type Outcome =
        | { kind: "ok"; acks: AckEntry[]; placed: Event[] }
        | { kind: "reject"; reject: RejectReason }
        | { kind: "conflict"; conflict: Draft; existing: string };
      const outcome = this.ctx.storage.transactionSync((): Outcome => {
        // Batches already on their way, or re-sent, when the session was ended for the machine's removal.
        if (this.seqOf(`cp/${info.session.slice("session:".length)}/${END_REMOVED}`)) return { kind: "reject", reject: { reason: "forbidden", eid: null } };
        const last = this.sql.exec<{ n: number | null }>("SELECT max(node_seq) AS n FROM events WHERE origin = ?", from).one().n ?? 0;
        let expected = last + 1;
        const fresh: Draft[] = [];
        for (const d of drafts) {
          const existing = this.seqOf(d.eid);
          if (existing && existing.sha !== d.sha) return { kind: "conflict", conflict: d, existing: existing.sha };
          if (existing) continue;
          if (d.node_seq !== expected) return { kind: "reject", reject: { reason: "gap", expected_node_seq: expected as NodeSeq } };
          fresh.push(d);
          expected++;
        }
        const { fresh: placed } = this.write(info.session, fresh);
        const acks = drafts.map((d) => ({ eid: d.eid, seq: this.seqOf(d.eid)!.seq }));
        return { kind: "ok", acks, placed };
      });
      if (outcome.kind === "ok") {
        await this.published(outcome.placed);
        return { ok: true, acks: outcome.acks };
      }
      if (outcome.kind === "reject") return { ok: false, reject: outcome.reject };
      const { conflict, existing } = outcome;
      const error = await cpEvent(info.session, `eid_conflict/${conflict.eid}/${conflict.sha.slice(0, 16)}`, { kind: "control_plane" }, {
        type: "error",
        payload: { where: "session.append", message: `eid_conflict ${conflict.eid}`, raw: { eid: conflict.eid, stored_sha256: existing, sent_sha256: conflict.sha } },
      });
      const { fresh } = this.ctx.storage.transactionSync(() => this.write(info.session, [error]));
      await this.published(fresh);
      return { ok: false, reject: { reason: "eid_conflict", eid: conflict.eid } };
    } finally {
      this.repl.commit(resend("append", { from, events }, events.map((e) => e.eid).join(" ")));
    }
  }

  /**
   * The first command after `after`, as the job the node runs. A node whose hello names the
   * `agents` feature gets the agent setup, later turns as `prompt` jobs and `close`; any other
   * node gets the M2 one-turn job and never a later turn.
   */
  async nextCommand(after: number, features: string[] = [], asker: NodeId | null = null): Promise<JobFrame | null> {
    const info = this.info();
    if (!info || (asker !== null && asker !== info.node)) return null;
    const agents = features.includes("agents") && info.agent !== undefined;
    const login = loginOf(info.source);
    // A login session never starts on a node that does not name the feature: it would run on the gateway.
    const blocked = (login !== null && !speaksLogin(features, login.provider)) || (info.agent?.required_api_lease === true && !["agents", "leases", "mixed_funding_v1"].every((f) => features.includes(f)));
    for (let from = after; ; ) {
      const r = this.sql.exec<Row>(`SELECT * FROM events WHERE seq > ? AND type IN ${COMMANDS} ORDER BY seq LIMIT 1`, from).toArray()[0];
      if (!r) return null;
      const payload = JSON.parse(r.payload);
      const nth = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM events WHERE type = 'prompt' AND seq <= ?", r.seq).one().n;
      if (r.type === "prompt" && nth === 1) {
        if (blocked) return null;
        // Nor does a session that ended before its first turn. What came after still goes: the machine
        // may hold a start whose ack was lost, and only the stop behind it ends that.
        if (isTerminal(this.fold().state)) {
          from = r.seq;
          continue;
        }
      }
      // The node counts the turns it ran, so a prompt it refused takes no number.
      const ran = this.sql.exec<{ t: number | null }>("SELECT json_extract(payload, '$.turn') AS t FROM events WHERE seq < ? AND type = 'status' AND json_extract(payload, '$.state') = 'idle' ORDER BY seq DESC LIMIT 1", r.seq).toArray()[0]?.t;
      const jobs: Record<string, () => Promise<Job | null>> = {
        prompt: async () =>
          nth === 1
            ? {
                kind: "start_session",
                prompt: payload.text,
                harness: info.harness,
                model: info.model,
                effort: info.effort ?? null,
                repo: info.repo,
                registry: await this.registry(),
                ...(agents ? { agent: info.agent } : {}),
                ...(info.source ? { source: info.source } : {}),
              }
            : agents
              ? { kind: "prompt", text: payload.text, turn: ran == null ? nth : ran + 1 }
              : null,
        approval: async () => ({ kind: "approval_decision", decision: payload }),
        cancel_request: async () => ({ kind: "cancel" }),
        close_request: async () => (agents ? { kind: "close", reason: payload.reason } : null),
      };
      const body = await jobs[r.type]!();
      if (body) return { seq: r.seq as Seq, eid: r.eid as EventId, body };
      from = r.seq;
    }
  }

  private eventsAfter(after: number, limit = Number.MAX_SAFE_INTEGER): Event[] {
    const session = this.info()!.session;
    return this.sql
      .exec<Row>("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?", after, limit)
      .toArray()
      .map((r) => this.toEvent(r, session));
  }

  page(after: number, limit: number): EventsPage | null {
    if (!this.info()) return null;
    return { events: this.eventsAfter(after, Math.min(Math.max(limit, 1), MAX_PAGE)), last_seq: this.fold().last_seq as Seq };
  }

  seqByEid(eid: string): Seq | null {
    return this.info() ? (this.seqOf(eid)?.seq ?? null) : null;
  }

  private request(requestId: string): { eid: EventId; payload: ApprovalRequest } | null {
    const r = this.sql
      .exec<{ eid: string; payload: string }>("SELECT eid, payload FROM events WHERE type = 'approval_request' AND json_extract(payload, '$.request_id') = ?", requestId)
      .toArray()[0];
    return r ? { eid: r.eid as EventId, payload: JSON.parse(r.payload) as ApprovalRequest } : null;
  }

  private decision(requestId: string): Failure | null {
    const r = this.sql.exec<{ payload: string }>("SELECT payload FROM events WHERE type = 'approval' AND json_extract(payload, '$.request_id') = ?", requestId).toArray()[0];
    return r ? fail(409, { error: "already_decided", decision: JSON.parse(r.payload) }) : null;
  }

  /** Appends the user's answer to an approval request. The actor is the authenticated device. */
  async decide(device: DeviceId, d: DecideRequest): Promise<{ seq: Seq } | Failure> {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      const info = this.info();
      if (!info) return fail(404, { error: "not_found" });
      const req = this.request(d.request_id);
      if (!req) return fail(409, { error: "unknown_request" });
      const event = await cpEvent(
        info.session,
        `approval/${d.request_id}`,
        { kind: "user", device },
        { type: "approval", payload: { request_id: d.request_id, outcome: "selected", option_id: d.option_id } },
        req.eid,
      );
      const result = this.ctx.storage.transactionSync((): { seq: Seq; fresh: Event[] } | Failure => {
        const prior = this.decision(d.request_id);
        if (prior) return prior;
        if (isTerminal(this.fold().state)) return fail(409, { error: "session_ended" });
        if (!req.payload.options.some((o) => o.option_id === d.option_id)) return fail(400, { error: "bad_option" });
        const { seqs, fresh } = this.write(info.session, [event]);
        return { seq: seqs[0]!, fresh };
      });
      if ("error" in result) return result;
      await this.published(result.fresh);
      return { seq: result.seq };
    } finally {
      this.repl.commit(resend("decide", { device, d }, d.request_id));
    }
  }

  async cancel(device: DeviceId, clientRequestId: string): Promise<{ seq: Seq } | Failure> {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      const info = this.info();
      if (!info) return fail(404, { error: "not_found" });
      if (info.conversation && info.tree?.parent === null) return await this.stop(info, device, clientRequestId);
      const event = await cpEvent(info.session, `cancel/${clientRequestId}`, { kind: "user", device }, { type: "cancel_request", payload: {} });
      const result = this.ctx.storage.transactionSync((): { seq: Seq; fresh: Event[] } | Failure => {
        const prior = this.seqOf(event.eid);
        if (prior) return { seq: prior.seq, fresh: [] };
        if (isTerminal(this.fold().state)) return fail(409, { error: "session_ended" });
        const { seqs, fresh } = this.write(info.session, [event]);
        return { seq: seqs[0]!, fresh };
      });
      if ("error" in result) return result;
      await this.published(result.fresh);
      if (info.tree) await swarm(this.env, info.tree.root).kill(info.tree.name, "cancelled", { kind: "user", device });
      return { seq: result.seq };
    } finally {
      this.repl.commit(resend("cancel", { device, clientRequestId }, clientRequestId));
    }
  }

  /**
   * Stop of a conversation (docs/M5.1-PLAN.md §1.3): an idle root is closed `done`; a turn under
   * way is cancelled and closed `cancelled` in one transaction. Either way the person's device is
   * the closer, and the tree kills what still runs below it. A repeated client_request_id answers
   * the first stop's seq.
   */
  private async stop(info: Info, device: DeviceId, clientRequestId: string): Promise<{ seq: Seq } | Failure> {
    const by = { kind: "user", device } as const;
    const cancel = await cpEvent(info.session, `cancel/${clientRequestId}`, by, { type: "cancel_request", payload: {} });
    const close = (reason: "done" | "cancelled") => cpEvent(info.session, `stop/${clientRequestId}`, by, { type: "close_request", payload: { reason, by } } as Pick<Event, "type" | "payload">);
    const [done, cancelled] = await Promise.all([close("done"), close("cancelled")]);
    const result = this.ctx.storage.transactionSync((): { seq: Seq; fresh: Event[]; running: boolean } | Failure => {
      const prior = this.seqOf(cancel.eid) ?? this.seqOf(done.eid);
      if (prior) return { seq: prior.seq, fresh: [], running: this.seqOf(cancel.eid) !== null };
      const state = this.fold().state;
      if (isTerminal(state)) return fail(409, { error: "session_ended" });
      const running = state !== "idle" || this.promptPending();
      const { seqs, fresh } = this.write(info.session, running ? [cancel, cancelled] : [done]);
      return { seq: seqs[0]!, fresh, running };
    });
    if ("error" in result) return result;
    await this.published(result.fresh);
    // Also on a repeat: a stop whose tree call was lost is finished by its retry.
    await swarm(this.env, info.tree!.root).stopConversation(by, result.running);
    return { seq: result.seq };
  }

  /** The stream: the backlog after `after`, then every new event. */
  async fetch(req: Request): Promise<Response> {
    if (!this.info()) return closedSocket(STREAM_CLOSE.notFound, "unknown session");
    const after = Number(new URL(req.url).searchParams.get("after") ?? 0);
    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ device: req.headers.get("x-alethio-device"), after });
    for (const frame of frames(this.eventsAfter(Number.isSafeInteger(after) && after > 0 ? after : 0))) server.send(frame);
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  webSocketClose(ws: CfWebSocket): void {
    try {
      ws.close();
    } catch {
      // Already closed.
    }
  }

  async alarm(): Promise<void> {
    for (const key of this.alarms.due(Date.now())) await (key === "own" ? this.ownAlarm() : this.repl.onAlarm());
  }

  /** Delivers commands to the node and the summary to the UserDO, retrying with backoff. */
  private async ownAlarm(): Promise<void> {
    try {
      const info = this.info();
      if (!info) return;
      let failed = false;
      const lastCommand = this.sql.exec<{ s: number | null }>(`SELECT max(seq) AS s FROM events WHERE type IN ${COMMANDS}`).one().s ?? 0;
      if (lastCommand > this.local.num("kicked_seq")) {
        try {
          await node(this.env, info.node).kick(info.session);
          this.local.set("kicked_seq", lastCommand);
        } catch (e) {
          console.log(`kick of ${info.node} for ${info.session} failed: ${e}`);
          failed = true;
        }
      }
      if (info.tree && this.fold().last_seq > this.meta.num("swarm_acked")) {
        try {
          const acked = this.meta.num("swarm_acked");
          const items: ProgressItem[] = this.sql
            .exec<Row>(`SELECT * FROM events WHERE seq > ? AND type IN ${PROGRESS} ORDER BY seq`, acked)
            .toArray()
            .map((r) => ({ seq: r.seq, ts: r.ts, type: r.type, payload: JSON.parse(r.payload) }));
          const upto = this.fold().last_seq;
          await swarm(this.env, info.tree.root).progress(info.session, items, upto);
          this.meta.set("swarm_acked", upto);
        } catch (e) {
          console.log(`progress for ${info.session} failed: ${e}`);
          failed = true;
        }
      }
      const summary = this.summary()!;
      if (summary.last_seq > this.local.num("pushed_seq")) {
        try {
          await user(this.env).upsertSummary(summary);
          this.local.set("pushed_seq", summary.last_seq);
        } catch {
          failed = true;
        }
      }
      const backoff = failed ? Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, this.local.num("backoff_ms") * 2)) : 0;
      this.local.set("backoff_ms", backoff);
      if (failed) this.alarms.set("own", Date.now() + backoff);
      await this.moveIfOffline();
    } finally {
      this.repl.commit(null);
    }
  }

  // ---------- the offline move (§1.6) ----------

  /** A session that may still move: `on_offline: move`, a node-independent workspace, no node has started it. */
  private movable(): Info | null {
    const info = this.info();
    if (!info || info.on_offline !== "move" || info.repo.provider !== "remote" || isTerminal(this.fold().state)) return null;
    const started = this.sql.exec("SELECT 1 FROM events WHERE type = 'status' AND json_extract(payload, '$.state') != 'queued' LIMIT 1").toArray().length > 0;
    return started ? null : info;
  }

  private moveAt(info: Info): number {
    return Number(this.meta.get("placed_at") ?? Date.parse(info.created_at)) + (info.move_after_ms ?? 60_000);
  }

  /** Arms the own alarm for the move check unless it is already due sooner. */
  private armMove(at?: number): void {
    const info = this.movable();
    if (!info) return;
    const when = at ?? this.moveAt(info);
    const cur = this.alarms.at("own");
    if (cur === null || cur > when) this.alarms.set("own", when);
  }

  /**
   * Re-places the session when its node has been offline for `move_after_ms` and never received its
   * start job (the old NodeDO releases it, so it can never send it later). Otherwise checks again
   * after another `move_after_ms`.
   */
  private async moveIfOffline(): Promise<void> {
    const info = this.movable();
    if (!info) return;
    const due = this.moveAt(info);
    if (Date.now() < due) return this.armMove(due);
    const again = Date.now() + (info.move_after_ms ?? 60_000);
    if ((await node(this.env, info.node).status()).online) return this.armMove(again);
    const need: Need = { harness: info.harness, model: info.model, provider: "repo", pinned: null, spawner: null, allowed: info.allowed ?? [info.node], exclude: [info.node], agents: info.conversation !== undefined, cappedApi: info.agent?.required_api_lease === true, ...(info.source ? { source: info.source } : {}) };
    const placed = place(need, await user(this.env).placementNodes());
    if (!placed.ok || !(await node(this.env, info.node).release(info.session))) return this.armMove(again);
    const moves = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM events WHERE type = 'placement'").one().n;
    const payload: PlacementPayload = { node: placed.node, previous: info.node, reason: "moved_offline", need: needOf(need), candidates: placed.candidates };
    const event = await cpEvent(info.session, `placement/${moves + 1}`, { kind: "control_plane" }, { type: "placement", payload } as Pick<Event, "type" | "payload">);
    const { fresh } = this.ctx.storage.transactionSync(() => {
      // Ended, started or moved during the awaits above.
      if (this.movable()?.node !== info.node) return { fresh: [] };
      this.meta.set("info", JSON.stringify({ ...info, node: placed.node }));
      this.meta.set("placed_at", Date.now());
      this.local.set("kicked_seq", 0);
      return this.write(info.session, [event]);
    });
    await this.published(fresh);
  }
}
