import {
  parseNodeToCp,
  PROTOCOL_VERSION,
  type CpToNode,
  type NodeCapabilities,
  type NodeEvent,
  type NodeId,
  type NodeToCp,
  type SessionId,
} from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import { config, session, swarm, user, type Env } from "./env.ts";
import { iso, Meta, migrate, ulid } from "./util.ts";

const SCHEMA = [["CREATE TABLE delivery(session TEXT PRIMARY KEY, acked_seq INTEGER, in_flight_seq INTEGER)"]];

export const CLOSE = { badToken: 4001, badProtocol: 4002, replaced: 4003 } as const;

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
  /** Per-session tail of event forwarding, so batches append in arrival order. */
  private chains = new Map<string, Promise<void>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.meta = new Meta(this.sql);
    migrate(this.sql, SCHEMA);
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
        return this.hello(ws, frame, (JSON.parse(message) as { capabilities?: unknown }).capabilities);
      case "events":
        return this.forward(ws, frame);
      case "job_ack":
        return this.jobAck(frame);
      case "coord":
        return void this.coord(ws, frame);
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
      return swarm(this.env, where.tree.root).coord(f.session, f.call, f.tool, f.args);
    })().catch((e) => ({ ok: false, code: "unavailable", text: `the control plane failed: ${e}`, data: null }));
    try {
      this.send(ws, { t: "coord_reply", call: f.call, reply: reply as never });
    } catch {
      // The socket closed; the node resends the call after it reconnects.
    }
  }

  private async hello(ws: CfWebSocket, f: Frame<"hello">, rawCapabilities: unknown): Promise<void> {
    if (f.protocol !== PROTOCOL_VERSION) return ws.close(CLOSE.badProtocol, `protocol ${f.protocol} not supported`);
    if (f.node !== this.meta.get("node")) return ws.close(CLOSE.badToken, "hello names another node");
    this.meta.set("name", f.name);
    this.meta.set("capabilities", JSON.stringify(f.capabilities));
    this.send(ws, { t: "welcome", protocol: PROTOCOL_VERSION, node: f.node, server_time: iso() });
    this.meta.set("welcomed", this.meta.get("socket")!);
    this.sql.exec("UPDATE delivery SET in_flight_seq = NULL");
    const sessions = await user(this.env).nodeSessions(f.node);
    for (const s of sessions) this.sql.exec("INSERT OR IGNORE INTO delivery VALUES (?, 0, NULL)", s);
    const all = this.sql.exec<{ session: SessionId }>("SELECT session FROM delivery").toArray();
    await Promise.all(all.map((r) => this.deliver(r.session)));
  }

  private forward(ws: CfWebSocket, f: Frame<"events">): Promise<void> {
    const from = this.meta.get("node") as NodeId;
    const run = async () => {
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
    if (!f.result.ok) console.log(`node ${this.meta.get("node")} job ${f.session}#${f.seq} not ok: ${f.result.reason}`);
    this.sql.exec(
      "UPDATE delivery SET acked_seq = max(acked_seq, ?), in_flight_seq = NULL WHERE session = ? AND in_flight_seq = ?",
      f.seq,
      f.session,
      f.seq,
    );
    await this.deliver(f.session);
  }

  /** Sends the session's next undelivered command, one in flight at a time. Idempotent. */
  private async deliver(sessionId: SessionId): Promise<void> {
    const ws = this.welcomed();
    const row = this.sql.exec<{ acked_seq: number; in_flight_seq: number | null }>("SELECT acked_seq, in_flight_seq FROM delivery WHERE session = ?", sessionId).toArray()[0];
    if (!ws || !row || row.in_flight_seq !== null) return;
    const caps = this.meta.get("capabilities");
    const features = caps ? ((JSON.parse(caps) as NodeCapabilities).features ?? []) : [];
    const job = await session(this.env, sessionId).nextCommand(row.acked_seq, features);
    if (!job) return;
    const still = this.sql.exec<{ acked_seq: number; in_flight_seq: number | null }>("SELECT acked_seq, in_flight_seq FROM delivery WHERE session = ?", sessionId).one();
    if (still.in_flight_seq !== null || still.acked_seq !== row.acked_seq || this.welcomed() !== ws) return;
    this.sql.exec("UPDATE delivery SET in_flight_seq = ? WHERE session = ?", job.seq, sessionId);
    this.send(ws, { t: "job", session: sessionId, seq: job.seq, eid: job.eid, body: job.body });
  }

  /** Called by a SessionDO after it appends a command. */
  async kick(sessionId: SessionId): Promise<void> {
    this.sql.exec("INSERT OR IGNORE INTO delivery VALUES (?, 0, NULL)", sessionId);
    await this.deliver(sessionId);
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

  webSocketClose(ws: CfWebSocket): void {
    try {
      ws.close();
    } catch {
      // Already closed.
    }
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
