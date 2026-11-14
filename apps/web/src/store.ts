// The session stream: one WebSocket per open session, folded through `reduceSession`. The PWA
// reads a session only here, never through GET .../events. A reconnect resumes with
// `after = last_seq`, and the reducer drops any overlap.
import { emptyView, parseApi, reduceSession, type Actor, type Event, type EventId, type Seq, type SessionId, type SessionView } from "@alethio/protocol";
import { refusalOf, type LoginNotice } from "./logins.ts";

/** Why a stream stopped for good. Only `unreachable` offers a retry. */
export type Ended = "unauthorized" | "forbidden" | "not_found" | "unreachable";
export type Conn = "connecting" | "live" | "reconnecting" | "closed" | { ended: Ended };

/** Application close codes the control plane sends instead of an HTTP status a browser cannot read. */
const CLOSE_CODES: Record<number, Ended> = { 4401: "unauthorized", 4403: "forbidden", 4404: "not_found" };
export const MAX_ATTEMPTS = 10;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_CAP_MS = 30_000;

/** Delay before retry `n` (0-based): 1 s doubling, capped at 30 s, with +-20 % jitter. */
export function backoffMs(n: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** n);
  return Math.round(base * (0.8 + 0.4 * random()));
}

/** Warnings worth showing inline: errors raised by the node's hub, compiler and gateway. */
const WARNING_SOURCES = new Set(["hub", "compiler", "gateway"]);

export interface RawRow {
  seq: Seq;
  eid: EventId;
  /** The wire type; for an event this reader does not know, its original type. */
  type: string;
  unknown: boolean;
  actor: string;
  ts: string;
  event: Event;
}

export interface StreamState {
  view: SessionView;
  raw: RawRow[];
  conn: Conn;
  /** Successful opens after the first. */
  reconnects: number;
  /** Socket opens attempted since the stream last went live; reset by `retry()`. */
  attempts: number;
  error: string | null;
  /** `error` events from the hub, compiler or gateway, by seq, so the timeline shows them as warnings. */
  warnings: Record<number, string>;
  /** Why a plan session's turn or start failed, oldest first (M5.2 §4). The session view has no field for it. */
  logins: LoginNotice[];
  /** The provider request id of the latest failed call, and the plan calls this turn made so far. */
  plan: { requestId: string | null; turnCalls: number };
}

export const initialStream = (session: SessionId): StreamState => ({
  view: emptyView(session),
  raw: [],
  conn: "connecting",
  reconnects: 0,
  attempts: 0,
  error: null,
  warnings: {},
  logins: [],
  plan: { requestId: null, turnCalls: 0 },
});

export const endedReason = (c: Conn): Ended | null => (typeof c === "object" ? c.ended : null);

const ACTOR: { [K in Actor["kind"]]: (a: Extract<Actor, { kind: K }>) => string } = {
  user: (a) => `user ${a.device}`,
  agent: (a) => `agent ${a.harness}`,
  node: (a) => `node ${a.node}`,
  control_plane: () => "control plane",
};

const actorLabel = (a: Actor) => (ACTOR[a.kind] as (a: Actor) => string)(a);

function row(e: Event): RawRow {
  const unknown = e.type === "unknown";
  return { seq: e.seq, eid: e.eid, type: unknown ? e.payload.original_type : e.type, unknown, actor: actorLabel(e.actor), ts: e.ts, event: e };
}

/** Applies one stream frame. Pure, so the browser and the tests share it. */
export function ingest(s: StreamState, text: string): StreamState {
  const frame = parseApi("stream_frame", text);
  if (!frame.ok) return { ...s, error: `bad stream frame: ${frame.message}` };
  let { view, raw, warnings, logins, plan } = s;
  for (const e of frame.value.events) {
    if (e.seq <= view.last_seq) continue;
    raw = [...raw, row(e)];
    view = reduceSession(view, e);
    if (e.type === "error" && WARNING_SOURCES.has(e.payload.where)) warnings = { ...warnings, [e.seq]: e.payload.where };
    if (e.type === "model_call") {
      const c = e.payload;
      plan = { requestId: c.upstream_request_id ?? plan.requestId, turnCalls: plan.turnCalls + (c.outcome === "rejected_limit" ? 0 : 1) };
    } else if (e.type === "status") {
      const { login, detail, state } = e.payload;
      const refusal = state === "failed" ? refusalOf(detail) : null;
      if (login || refusal) logins = [...logins, { seq: e.seq, failure: login ?? null, refusal, requestId: plan.requestId, turnCalls: plan.turnCalls }];
      if (state === "running" || login) plan = { requestId: null, turnCalls: 0 };
    }
  }
  return view === s.view ? s : { ...s, view, raw, warnings, logins, plan };
}

export interface SocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number }) => void) | null;
  close(): void;
}

export interface StreamOptions {
  url: (after: number) => string;
  open?: (url: string) => SocketLike;
  /** Delay before reconnect attempt `n` (0-based). */
  backoff?: (n: number) => number;
}

export interface Stream {
  close(): void;
  /** Starts over after `unreachable`; does nothing in any other state. */
  retry(): void;
}

export function streamUrl(ulid: string, loc: { protocol: string; host: string } = location): (after: number) => string {
  const scheme = loc.protocol === "https:" ? "wss:" : "ws:";
  return (after) => `${scheme}//${loc.host}/api/sessions/${ulid}/stream?after=${after}`;
}

/** Opens the stream and keeps it open until `close()` or a permanent end; `onChange` gets every new state. */
export function openStream(session: SessionId, onChange: (s: StreamState) => void, o: StreamOptions): Stream {
  const open = o.open ?? ((url: string) => new WebSocket(url) as unknown as SocketLike);
  const backoff = o.backoff ?? ((n: number) => backoffMs(n));
  let state = initialStream(session);
  let socket: SocketLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let opened = false;
  let stopped = false;
  /** Retries scheduled since the stream was last live; indexes the backoff. */
  let retries = 0;

  const set = (next: StreamState) => {
    if (next === state) return;
    state = next;
    onChange(state);
  };

  const connect = () => {
    const ws = open(o.url(state.view.last_seq));
    socket = ws;
    set({ ...state, attempts: state.attempts + 1 });
    ws.onopen = () => {
      retries = 0;
      set({ ...state, conn: "live", attempts: 0, reconnects: opened ? state.reconnects + 1 : state.reconnects });
      opened = true;
    };
    ws.onmessage = (m) => {
      if (typeof m.data === "string") set(ingest(state, m.data));
    };
    ws.onclose = (ev) => {
      if (stopped || socket !== ws) return;
      socket = null;
      const ended = CLOSE_CODES[ev.code ?? 0] ?? (state.attempts >= MAX_ATTEMPTS ? "unreachable" : null);
      if (ended) return set({ ...state, conn: { ended } });
      set({ ...state, conn: "reconnecting" });
      timer = setTimeout(connect, backoff(retries++));
    };
  };

  connect();
  return {
    close() {
      stopped = true;
      if (timer) clearTimeout(timer);
      socket?.close();
      set({ ...state, conn: "closed" });
    },
    retry() {
      if (stopped || endedReason(state.conn) !== "unreachable") return;
      retries = 0;
      set({ ...state, conn: "connecting", attempts: 0 });
      connect();
    },
  };
}
