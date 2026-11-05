import type {
  AckEntry,
  Actor,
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
  NodeSeq,
  RejectReason,
  RepoRef,
  Seq,
  SessionId,
  Effort,
  Job,
  RegistrySnapshot,
  RegistryVersion,
  SessionSummary,
} from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import { nodeBatchViolation, originOf } from "./allow.ts";
import { node, user, type Env } from "./env.ts";
import { snapshotOf } from "./registry-do.ts";
import { EMPTY, isTerminal, step, type Fold } from "./summary.ts";
import { closedSocket, fail, iso, Meta, migrate, sha256Hex, STREAM_CLOSE, type Failure } from "./util.ts";

const SCHEMA = [
  [
    `CREATE TABLE events(seq INTEGER PRIMARY KEY, eid TEXT NOT NULL UNIQUE, v INTEGER, ts TEXT, epoch INTEGER,
       actor TEXT, origin TEXT, type TEXT, payload TEXT, body_sha256 TEXT, causation_id TEXT, node_seq INTEGER)`,
    "CREATE INDEX events_origin_node_seq ON events(origin, node_seq)",
  ],
  // M2 keeps `effort` and `registry_version` in meta.info and the snapshot in meta.registry; an M1 session reads as effort null, registry 0.
  [],
];

const EPOCH = 16 as Epoch;
const COMMANDS = "('prompt','approval','cancel_request')";
const FRAME_BUDGET = 512 << 10;
const MAX_PAGE = 1000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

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
}

type Info = Omit<InitArgs, "prompt" | "device" | "registry"> & { registry_version: number };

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
  private meta: Meta;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.meta = new Meta(this.sql);
    migrate(this.sql, SCHEMA);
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
    await this.ctx.storage.setAlarm(Date.now());
  }

  async init(a: InitArgs): Promise<SessionSummary> {
    const drafts = await Promise.all([
      cpEvent(a.session, `epoch/${EPOCH}`, { kind: "control_plane" }, { type: "epoch", payload: { epoch: EPOCH, primary: a.node } }),
      cpEvent(a.session, "prompt", { kind: "user", device: a.device }, { type: "prompt", payload: { text: a.prompt } }),
      cpEvent(a.session, "queued", { kind: "control_plane" }, { type: "status", payload: { state: "queued" } }),
    ] as Promise<Draft>[]);
    const { fresh } = this.ctx.storage.transactionSync(() => {
      if (!this.info()) {
        const { prompt: _p, device: _d, registry, ...rest } = a;
        const info: Info = { ...rest, effort: rest.effort ?? null, registry_version: registry?.version ?? 0 };
        this.meta.set("info", JSON.stringify(info));
        if (registry) this.meta.set("registry", JSON.stringify(registry));
        this.meta.set("epoch", EPOCH);
      }
      return this.write(a.session, drafts);
    });
    await this.published(fresh);
    return this.summary()!;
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
    };
  }

  async append(from: NodeId, events: NodeEvent[]): Promise<AppendResult> {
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
  }

  /** The first command after `after`, as the job the node runs. */
  async nextCommand(after: number): Promise<JobFrame | null> {
    const info = this.info();
    const r = this.sql.exec<Row>(`SELECT * FROM events WHERE seq > ? AND type IN ${COMMANDS} ORDER BY seq LIMIT 1`, after).toArray()[0];
    if (!info || !r) return null;
    const payload = JSON.parse(r.payload);
    const jobs: Record<string, () => Promise<Job>> = {
      prompt: async () => ({
        kind: "start_session",
        prompt: payload.text,
        harness: info.harness,
        model: info.model,
        effort: info.effort ?? null,
        repo: info.repo,
        registry: await this.registry(),
      }),
      approval: async () => ({ kind: "approval_decision", decision: payload }),
      cancel_request: async () => ({ kind: "cancel" }),
    };
    return { seq: r.seq as Seq, eid: r.eid as EventId, body: await jobs[r.type]!() };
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
  }

  async cancel(device: DeviceId, clientRequestId: string): Promise<{ seq: Seq } | Failure> {
    const info = this.info();
    if (!info) return fail(404, { error: "not_found" });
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

  /** Delivers commands to the node and the summary to the UserDO, retrying with backoff. */
  async alarm(): Promise<void> {
    const info = this.info();
    if (!info) return;
    let failed = false;
    const lastCommand = this.sql.exec<{ s: number | null }>(`SELECT max(seq) AS s FROM events WHERE type IN ${COMMANDS}`).one().s ?? 0;
    if (lastCommand > this.meta.num("kicked_seq")) {
      try {
        await node(this.env, info.node).kick(info.session);
        this.meta.set("kicked_seq", lastCommand);
      } catch {
        failed = true;
      }
    }
    const summary = this.summary()!;
    if (summary.last_seq > this.meta.num("pushed_seq")) {
      try {
        await user(this.env).upsertSummary(summary);
        this.meta.set("pushed_seq", summary.last_seq);
      } catch {
        failed = true;
      }
    }
    const backoff = failed ? Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, this.meta.num("backoff_ms") * 2)) : 0;
    this.meta.set("backoff_ms", backoff);
    if (failed) await this.ctx.storage.setAlarm(Date.now() + backoff);
  }
}
