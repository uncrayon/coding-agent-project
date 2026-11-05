// The session stream: one WebSocket per open session, folded through `reduceSession`. The PWA
// reads a session only here, never through GET .../events. A reconnect resumes with
// `after = last_seq`, and the reducer drops any overlap.
import { emptyView, parseApi, reduceSession, type Actor, type Event, type EventId, type Seq, type SessionId, type SessionView } from "@alethio/protocol";

export type Conn = "connecting" | "live" | "reconnecting" | "closed";

export interface RawRow {
  seq: Seq;
  eid: EventId;
  /** The wire type; for an event this reader does not know, its original type. */
  type: string;
  unknown: boolean;
  actor: string;
}

export interface StreamState {
  view: SessionView;
  raw: RawRow[];
  conn: Conn;
  /** Successful opens after the first. */
  reconnects: number;
  error: string | null;
}

export const initialStream = (session: SessionId): StreamState => ({ view: emptyView(session), raw: [], conn: "connecting", reconnects: 0, error: null });

const ACTOR: { [K in Actor["kind"]]: (a: Extract<Actor, { kind: K }>) => string } = {
  user: (a) => `user ${a.device}`,
  agent: (a) => `agent ${a.harness}`,
  node: (a) => `node ${a.node}`,
  control_plane: () => "control plane",
};

const actorLabel = (a: Actor) => (ACTOR[a.kind] as (a: Actor) => string)(a);

function row(e: Event): RawRow {
  const unknown = e.type === "unknown";
  return { seq: e.seq, eid: e.eid, type: unknown ? e.payload.original_type : e.type, unknown, actor: actorLabel(e.actor) };
}

/** Applies one stream frame. Pure, so the browser and the tests share it. */
export function ingest(s: StreamState, text: string): StreamState {
  const frame = parseApi("stream_frame", text);
  if (!frame.ok) return { ...s, error: `bad stream frame: ${frame.message}` };
  let { view, raw } = s;
  for (const e of frame.value.events) {
    if (e.seq <= view.last_seq) continue;
    raw = [...raw, row(e)];
    view = reduceSession(view, e);
  }
  return view === s.view ? s : { ...s, view, raw };
}

export interface SocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  close(): void;
}

export interface StreamOptions {
  url: (after: number) => string;
  open?: (url: string) => SocketLike;
  /** Delay before reconnect attempt `n` (0-based). */
  backoff?: (n: number) => number;
}

const defaultBackoff = (n: number) => Math.min(5000, 250 * 2 ** n);

export function streamUrl(ulid: string, loc: { protocol: string; host: string } = location): (after: number) => string {
  const scheme = loc.protocol === "https:" ? "wss:" : "ws:";
  return (after) => `${scheme}//${loc.host}/api/sessions/${ulid}/stream?after=${after}`;
}

/** Opens the stream and keeps it open until `close()`; `onChange` gets every new state. */
export function openStream(session: SessionId, onChange: (s: StreamState) => void, o: StreamOptions): { close(): void } {
  const open = o.open ?? ((url: string) => new WebSocket(url) as unknown as SocketLike);
  const backoff = o.backoff ?? defaultBackoff;
  let state = initialStream(session);
  let socket: SocketLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let opened = false;
  let stopped = false;

  const set = (next: StreamState) => {
    if (next === state) return;
    state = next;
    onChange(state);
  };

  const connect = () => {
    const ws = open(o.url(state.view.last_seq));
    socket = ws;
    ws.onopen = () => {
      failures = 0;
      set({ ...state, conn: "live", reconnects: opened ? state.reconnects + 1 : state.reconnects });
      opened = true;
    };
    ws.onmessage = (m) => {
      if (typeof m.data === "string") set(ingest(state, m.data));
    };
    ws.onclose = () => {
      if (stopped || socket !== ws) return;
      socket = null;
      set({ ...state, conn: "reconnecting" });
      timer = setTimeout(connect, backoff(failures++));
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
  };
}
