import {
  parseNodeToCp,
  PROTOCOL_VERSION,
  type CpEndpoint,
  type CpId,
  type CpToNode,
  type LoginCallId,
  type LoginProvider,
  type NodeCapabilities,
  type NodeEvent,
  type NodeId,
  type NodeToCp,
  type SessionId,
  type SetLoginOutcome,
  type SetLoginRequest,
} from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import { config, session, swarm, user, type Env } from "./env.ts";
import { closedSocket, fail, iso, Meta, migrate, ulid, type Failure } from "./util.ts";
import { loginsOffFor, speaksLogin } from "./logins.ts";
import { Alarms } from "./repl/hooks.ts";

const SCHEMA = [
  ["CREATE TABLE delivery(session TEXT PRIMARY KEY, acked_seq INTEGER, in_flight_seq INTEGER)"],
  // M4: whether any job of the session ever went out on a link; a session that never sent one may move (§1.6).
  ["ALTER TABLE delivery ADD COLUMN sent INTEGER NOT NULL DEFAULT 0"],
  // Refused jobs their SessionDO has not recorded yet.
  ["CREATE TABLE refusals(session TEXT, seq INTEGER, reason TEXT, tries INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(session, seq))", "CREATE TABLE local_meta(key TEXT PRIMARY KEY, value TEXT)"],
];

export const CLOSE = { badToken: 4001, badProtocol: 4002, replaced: 4003, moved: 4409, notYet: 4503 } as const;

export interface NodeStatus {
  online: boolean;
  last_seen: string | null;
  capabilities: NodeCapabilities | null;
}

type Frame<T extends NodeToCp["t"]> = Extract<NodeToCp, { t: T }>;

/** One execution node's link: its socket, event forwarding, and job delivery from session logs. */
export class NodeDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private meta: Meta;
  private alarms: Alarms;
  /** Per-session tail of event forwarding, so batches append in arrival order. */
  private chains = new Map<string, Promise<void>>();
  /** `SetLogin` calls waiting for their `SetLoginResult`, by call id. Memory only: a call never outlives its request. */
  private calls = new Map<string, { ws: CfWebSocket; provider: LoginProvider; settle: (r: SetLoginOutcome | Failure) => void }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.meta = new Meta(this.sql);
    migrate(this.sql, SCHEMA);
    this.alarms = new Alarms(ctx);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** The newest socket. Older ones are closing with 4003 and may still be listed. */
  private socket(): CfWebSocket | null {
    const tag = this.meta.get("socket");
    return tag ? (this.ctx.getWebSockets(tag)[0] ?? null) : null;
  }

  /** The newest socket once its hello was welcomed; jobs go only there. */
  private welcomed(): CfWebSocket | null {
    return this.meta.get("welcomed") === this.meta.get("socket") ? this.socket() : null;
  }

  private send(ws: CfWebSocket, frame: CpToNode): void {
    ws.send(JSON.stringify(frame));
  }

  /** The node link upgrade. The Worker has already authenticated the node token. */
  async fetch(req: Request): Promise<Response> {
    // A connect authenticated just before the removal.
    if (this.meta.get("revoked")) return closedSocket(CLOSE.badToken, "machine removed");
    const nodeId = req.headers.get("x-alethio-node")!;
    for (const old of this.ctx.getWebSockets()) old.close(CLOSE.replaced, "replaced by a newer socket");
    this.meta.set("node", nodeId);
    this.meta.set("last_frame_at", Date.now());
    const tag = ulid();
    this.meta.set("socket", tag);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [tag]);
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  async webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): Promise<void> {
    if (ws !== this.socket() || typeof message !== "string") return;
    this.meta.set("last_frame_at", Date.now());
    const parsed = parseNodeToCp(message);
    if (!parsed.ok) {
      const sessionId = sessionOf(message);
      console.log(`node ${this.meta.get("node")} frame rejected: ${parsed.code} ${parsed.message}`);
      if (sessionId) this.send(ws, { t: "reject", session: sessionId, reason: parsed.code, eid: null });
      return;
    }
    const frame = parsed.value;
    switch (frame.t) {
      case "hello":
        return this.hello(ws, frame, frame.capabilities);
      case "capabilities":
        return this.capabilities(ws, frame.capabilities);
      case "events":
        return this.forward(ws, frame);
      case "job_ack":
        return this.jobAck(frame);
      case "coord":
        return void this.coord(ws, frame);
      case "budget_lease":
        return this.budgetLease(ws, frame);
      case "set_login_result":
        return this.setLoginResult(ws, frame);
    }
  }

  /**
   * A native tool call from this node's hub (M3 §1.6): routed to the tree of a session this node
   * owns, answered with the same call id. Not chained per session, so a long-poll blocks nothing.
   */
  private async coord(ws: CfWebSocket, f: Frame<"coord">): Promise<void> {
    const reply = await (async () => {
      const where = await session(this.env, f.session).tree();
      if (!where || where.node !== this.meta.get("node")) return { ok: false, code: "not_found", text: "no such session on this node", data: null };
      return swarm(this.env, where.tree.root).coord(f.session, f.call, f.tool, f.args, f.fork ?? null);
    })().catch((e) => {
      // A deployment mid hand-off: the hub sends the call again, after following `moved` if one comes.
      const moving = /read only: (draining|read_only)/.exec(String(e))?.[1];
      return { ok: false, code: moving ?? "unavailable", text: `the control plane failed: ${e}`, data: null };
    });
    try {
      this.send(ws, { t: "coord_reply", call: f.call, reply: reply as never });
    } catch {
      // The socket closed; the node resends the call after it reconnects.
    }
  }

  /** A node asks for (or returns) its lease of a tree's budget; SwarmDO keeps the ledger (§1.13 f). */
  private async budgetLease(ws: CfWebSocket, f: Frame<"budget_lease">): Promise<void> {
    const lease = await swarm(this.env, f.root)
      .lease(this.meta.get("node") as NodeId, f.want, f.spent)
      .catch((e) => {
        console.log(`lease for ${f.root} failed: ${e}`);
        return null;
      });
    if (!lease) return;
    try {
      this.send(ws, { t: "budget_grant", root: f.root, lease });
    } catch {
      // The socket closed; the node asks again.
    }
  }

  /**
   * For a node whose hello names `endpoints`: this deployment's id and the user's other deployments'
   * public URLs (§1.10), so it can follow a hand-off or fail over. Nothing on an M3 deployment.
   */
  private async whereAmI(caps: Frame<"hello">["capabilities"]): Promise<{ cp: CpId; endpoints: CpEndpoint[] } | Record<string, never>> {
    const self = config(this.env).cp;
    if (!self || !caps.features?.includes("endpoints")) return {};
    const stub = user(this.env) as unknown as { replRpc(op: string, msg: unknown): Promise<unknown> };
    const status = (await stub.replRpc("status", { name: "user:default", body: {} }).catch(() => null)) as { deployments?: { cp: CpEndpoint }[] } | null;
    const endpoints = (status?.deployments ?? []).filter((d) => d.cp.cp !== self.id).map((d) => ({ cp: d.cp.cp, index: d.cp.index, url: d.cp.url }));
    return { cp: self.id as CpId, endpoints };
  }

  /** What the node can run, from its hello or a later `capabilities` frame: one path for placement and the `nodes` projection. */
  private async storeCapabilities(node: NodeId, caps: NodeCapabilities): Promise<void> {
    this.meta.set("capabilities", JSON.stringify(caps));
    try {
      await user(this.env).nodeHello(node, caps, (config(this.env).cp?.id ?? null) as CpId | null);
    } catch (e) {
      console.log(`node ${node} projection not written: ${e}`);
    }
  }

  private async hello(ws: CfWebSocket, f: Frame<"hello">, caps: NodeCapabilities): Promise<void> {
    if (f.protocol !== PROTOCOL_VERSION) return ws.close(CLOSE.badProtocol, `protocol ${f.protocol} not supported`);
    if (f.node !== this.meta.get("node")) return ws.close(CLOSE.badToken, "hello names another node");
    this.meta.set("name", f.name);
    await this.storeCapabilities(f.node, caps);
    const updates = caps.features?.includes("capabilities") ? { capability_updates: true } : {};
    const leases = caps.features?.includes("leases") ? { budget_leases: true } : {};
    this.send(ws, { t: "welcome", protocol: PROTOCOL_VERSION, node: f.node, server_time: iso(), ...(await this.whereAmI(caps)), ...updates, ...leases });
    this.meta.set("welcomed", this.meta.get("socket")!);
    if (caps.features?.includes("logins")) this.send(ws, { t: "logins_off", providers: loginsOffFor(config(this.env).loginsOff, caps.features) });
    this.sql.exec("UPDATE delivery SET in_flight_seq = NULL");
    const sessions = await user(this.env).nodeSessions(f.node);
    for (const s of sessions) this.sql.exec("INSERT OR IGNORE INTO delivery(session, acked_seq, in_flight_seq) VALUES (?, 0, NULL)", s);
    const all = this.sql.exec<{ session: SessionId }>("SELECT session FROM delivery").toArray();
    await Promise.all(all.map((r) => this.deliver(r.session)));
  }

  /** A harness changed state or a provider key was stored after the hello (docs/M5-PLAN.md §1.4): the whole set replaces the stored one. */
  private async capabilities(ws: CfWebSocket, caps: NodeCapabilities): Promise<void> {
    if (this.welcomed() !== ws) return ws.close(CLOSE.badProtocol, "capabilities before hello");
    await this.storeCapabilities(this.meta.get("node") as NodeId, caps);
  }

  private forward(ws: CfWebSocket, f: Frame<"events">): Promise<void> {
    const from = this.meta.get("node") as NodeId;
    const run = async () => {
      // Queued before the removal.
      if (this.meta.get("revoked")) return;
      try {
        const r = await session(this.env, f.session).append(from, f.events as NodeEvent[]);
        this.send(ws, r.ok ? { t: "ack", session: f.session, acks: r.acks } : { t: "reject", session: f.session, ...r.reject });
      } catch (e) {
        console.log(`append to ${f.session} failed: ${e}`);
        ws.close(1011, "append failed; reconnect and resend");
      }
    };
    const next = (this.chains.get(f.session) ?? Promise.resolve()).then(run);
    this.chains.set(f.session, next);
    return next;
  }

  private async jobAck(f: Frame<"job_ack">): Promise<void> {
    if (!f.result.ok) {
      console.log(`node ${this.meta.get("node")} job ${f.session}#${f.seq} not ok: ${f.result.reason}`);
      // Only for the job this link was sent: the frame alone names any session.
      this.sql.exec("INSERT OR IGNORE INTO refusals(session, seq, reason) SELECT session, in_flight_seq, ? FROM delivery WHERE session = ? AND in_flight_seq = ?", f.result.reason, f.session, f.seq);
    }
    this.sql.exec(
      "UPDATE delivery SET acked_seq = max(acked_seq, ?), in_flight_seq = NULL WHERE session = ? AND in_flight_seq = ?",
      f.seq,
      f.session,
      f.seq,
    );
    if (!f.result.ok) await this.recordRefusals();
    await this.deliver(f.session);
  }

  /** A session that cannot take a refusal now is asked again by the alarm, so it never holds up delivery. */
  private async recordRefusals(): Promise<void> {
    for (const r of this.sql.exec<{ session: SessionId; seq: number; reason: string; tries: number }>("SELECT * FROM refusals").toArray()) {
      try {
        await session(this.env, r.session).jobRefused(r.seq, r.reason, this.meta.get("node") as NodeId);
        this.sql.exec("DELETE FROM refusals WHERE session = ? AND seq = ?", r.session, r.seq);
      } catch (e) {
        console.log(`refusal of ${r.session}#${r.seq} not recorded: ${e}`);
        this.sql.exec("UPDATE refusals SET tries = tries + 1 WHERE session = ? AND seq = ?", r.session, r.seq);
        this.alarms.set("own", Date.now() + Math.min(1000 * 2 ** r.tries, 300_000));
      }
    }
  }

  async alarm(): Promise<void> {
    this.alarms.due(Date.now());
    await this.recordRefusals();
  }

  /** Sends the session's next undelivered command, one in flight at a time. Idempotent. */
  private async deliver(sessionId: SessionId): Promise<void> {
    const ws = this.welcomed();
    const row = this.sql.exec<{ acked_seq: number; in_flight_seq: number | null }>("SELECT acked_seq, in_flight_seq FROM delivery WHERE session = ?", sessionId).toArray()[0];
    if (!ws || !row || row.in_flight_seq !== null) return;
    const caps = this.meta.get("capabilities");
    const features = caps ? ((JSON.parse(caps) as NodeCapabilities).features ?? []) : [];
    const job = await session(this.env, sessionId).nextCommand(row.acked_seq, features, this.meta.get("node") as NodeId);
    if (!job) return;
    const still = this.sql.exec<{ acked_seq: number; in_flight_seq: number | null }>("SELECT acked_seq, in_flight_seq FROM delivery WHERE session = ?", sessionId).toArray()[0];
    if (!still || still.in_flight_seq !== null || still.acked_seq !== row.acked_seq || this.welcomed() !== ws) return;
    this.sql.exec("UPDATE delivery SET in_flight_seq = ?, sent = 1 WHERE session = ?", job.seq, sessionId);
    this.send(ws, { t: "job", session: sessionId, seq: job.seq, eid: job.eid, body: job.body });
  }

  /**
   * The phone's `SetLogin` (docs/M5.2-PLAN.md §1.4): sends the frame once and answers from the node's
   * `SetLoginResult`. 503 when the node is not connected or its socket closes first, 504 when it stays
   * connected and does not answer in time. Never retried: a repeat is the person's.
   */
  async setLogin(req: SetLoginRequest): Promise<SetLoginOutcome | Failure> {
    const ws = this.welcomed();
    const status = this.status();
    if (!ws || !status.online) return fail(503, { error: "node_offline" });
    if (!speaksLogin(status.capabilities?.features, req.provider)) return fail(409, { error: "login_unavailable", provider: req.provider, why: "node_too_old" });
    const call = ulid() as LoginCallId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = new Promise<SetLoginOutcome | Failure>((settle) => {
      this.calls.set(call, { ws, provider: req.provider, settle });
      timer = setTimeout(() => settle(fail(504, { error: "node_timeout" })), config(this.env).setLoginTimeoutMs);
    });
    try {
      this.send(ws, { t: "set_login", call, provider: req.provider, action: req.action });
    } catch {
      this.calls.get(call)?.settle(fail(503, { error: "node_offline" }));
    }
    try {
      return await answer;
    } finally {
      clearTimeout(timer);
      this.calls.delete(call);
    }
  }

  private setLoginResult(ws: CfWebSocket, f: Frame<"set_login_result">): void {
    const waiting = this.calls.get(f.call);
    if (!waiting || waiting.ws !== ws) return;
    waiting.settle(f.outcome.kind === "ok" ? f.outcome : fail(409, { error: "login_unavailable", provider: waiting.provider, why: f.outcome.why }));
  }

  /** Called by a SessionDO after it appends a command. */
  async kick(sessionId: SessionId): Promise<void> {
    this.sql.exec("INSERT OR IGNORE INTO delivery(session, acked_seq, in_flight_seq) VALUES (?, 0, NULL)", sessionId);
    await this.deliver(sessionId);
  }

  /**
   * Gives up a session that has never had a job on any link, so it can move to another node. False
   * while the node is linked or once a job went out: then the session stays here.
   */
  release(sessionId: SessionId): boolean {
    if (this.status().online) return false;
    const row = this.sql.exec<{ sent: number }>("SELECT sent FROM delivery WHERE session = ?", sessionId).toArray()[0];
    if (row?.sent) return false;
    this.sql.exec("DELETE FROM delivery WHERE session = ?", sessionId);
    return true;
  }

  /** The machine was removed: this link and every later one is closed, and no frame is taken. */
  revoke(): void {
    this.meta.set("revoked", "1");
    this.meta.set("socket", "");
    for (const ws of this.ctx.getWebSockets()) ws.close(CLOSE.badToken, "machine removed");
    for (const waiting of this.calls.values()) waiting.settle(fail(503, { error: "node_offline" }));
  }

  /**
   * Sends every open link to another deployment (§1.2 fence, §1.10): `moved`, then close 4409. The
   * source UserDO calls this for each node at a hand-off's fence; a replica's connect route does
   * the same for one socket.
   */
  moved(to: CpId, reason: "handoff" | "force" | "replica", url?: string): number {
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      try {
        this.send(ws, { t: "moved", to, reason, ...(url ? { url } : {}) });
        ws.close(CLOSE.moved, `moved to ${to}`);
      } catch {
        // Already closing.
      }
    }
    return sockets.length;
  }

  status(): NodeStatus {
    const ws = this.socket();
    const lastFrame = this.meta.num("last_frame_at");
    const pong = ws ? (this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0) : 0;
    const seen = Math.max(lastFrame, pong);
    const caps = this.meta.get("capabilities");
    return {
      online: ws !== null && Date.now() - seen < config(this.env).livenessMs,
      last_seen: seen ? iso(seen) : null,
      capabilities: caps ? (JSON.parse(caps) as NodeCapabilities) : null,
    };
  }

  async webSocketClose(ws: CfWebSocket): Promise<void> {
    const current = ws === this.socket();
    try {
      ws.close();
    } catch {
      // Already closed.
    }
    for (const waiting of this.calls.values()) if (waiting.ws === ws) waiting.settle(fail(503, { error: "node_offline" }));
    const id = this.meta.get("node");
    if (current && id) await user(this.env).nodeGone(id as NodeId).catch(() => {});
  }
}

function sessionOf(text: string): SessionId | null {
  try {
    const s = (JSON.parse(text) as { session?: unknown }).session;
    return typeof s === "string" && /^session:[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(s) ? (s as SessionId) : null;
  } catch {
    return null;
  }
}

