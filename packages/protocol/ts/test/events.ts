// Builds wire events for tests and runs each through the protocol parser, so a fixture that the
// real parser would reject fails here instead of testing a shape the PWA never sees.
import { parseEvent, type Event } from "../src/index.ts";

export const SESSION_ULID = "01JC0000000000000000000000";
export const SESSION = `session:${SESSION_ULID}`;
export const NODE = "node:01JC0000000000000000000001";
export const DEVICE = "device:01JC0000000000000000000002";
export const REQ1 = "apr_01JC0000000000000000000003";
export const REQ2 = "apr_01JC0000000000000000000004";

const actors = {
  cp: { kind: "control_plane" },
  user: { kind: "user", device: DEVICE },
  agent: { kind: "agent", harness: "claude-code" },
  node: { kind: "node", node: NODE },
} as const;

export function wire(seq: number, type: string, payload: unknown, o: { actor?: keyof typeof actors; v?: number } = {}): Record<string, unknown> {
  const fromNode = o.actor === "agent" || o.actor === "node";
  return {
    v: o.v ?? 1,
    seq,
    eid: fromNode ? `${NODE}/ev_${String(seq).padStart(26, "0")}` : `cp/${SESSION_ULID}/t${seq}`,
    ts: "2026-11-05T10:00:00Z",
    epoch: 16,
    session: SESSION,
    actor: actors[o.actor ?? (fromNode ? "agent" : "cp")],
    causation_id: null,
    node_seq: fromNode ? seq : null,
    type,
    payload,
  };
}

export function ev(seq: number, type: string, payload: unknown, o: Parameters<typeof wire>[3] = {}): Event {
  const r = parseEvent(JSON.stringify(wire(seq, type, payload, o)));
  if (!r.ok) throw new Error(`fixture ${type}@${seq} rejected: ${r.message}`);
  return r.value;
}

export const status = (seq: number, state: string, extra: object = {}) => ev(seq, "status", { state, ...extra }, { actor: state === "queued" ? "cp" : "node" });
export const chunk = (seq: number, channel: "answer" | "thought", text: string) => ev(seq, "message_chunk", { channel, text, parts: 1, meta: [null] }, { actor: "agent" });
export const tool = (seq: number, id: string, op: "create" | "patch", fields: object = {}) => ev(seq, "tool_call", { tool_call_id: id, op, raw: {}, ...fields }, { actor: "agent" });
export const toolResult = (seq: number, id: string, s: "completed" | "failed") => ev(seq, "tool_result", { tool_call_id: id, op: "patch", status: s, raw: {} }, { actor: "agent" });

export const OPTIONS = [
  { option_id: "allow", kind: "allow_once", name: "Allow" },
  { option_id: "reject", kind: "reject_once", name: "Reject" },
];
export const approvalRequest = (seq: number, request_id: string, tool_call_id: string) =>
  ev(seq, "approval_request", { request_id, tool_call_id, options: OPTIONS, raw: {} }, { actor: "agent" });
export const approval = (seq: number, request_id: string, option_id = "allow") =>
  ev(seq, "approval", { request_id, outcome: "selected", option_id }, { actor: "user" });

export const opening = (): Event[] => [
  ev(1, "epoch", { epoch: 16, primary: NODE }),
  ev(2, "prompt", { text: "create hello.txt containing hi\nsecond line" }, { actor: "user" }),
  status(3, "queued"),
  status(4, "starting"),
  status(5, "running"),
];

export const checkpoint = (seq: number) =>
  ev(
    seq,
    "workspace",
    {
      op: "checkpoint",
      node: NODE,
      repo: { provider: "node_local", node: NODE, name: "scratch" },
      branch: `alethio/${SESSION_ULID}`,
      commit: "a".repeat(40),
      parent: "b".repeat(40),
      files_changed: 1,
      agent_commits: 0,
      trailers: { agent_session: SESSION, causation_id: `${NODE}/ev_done`, harness: "claude-code", model: "deepseek-flash" },
    },
    { actor: "node" },
  );

let mc = 0;
const ULID_TAIL = (n: number) => `01JB4TWKCRQRP9P82N4BEN${String(n).padStart(4, "0")}`;

export function modelCall(seq: number, o: { nanousd?: number | null; input?: number; output?: number; partial?: boolean; outcome?: string } = {}): Event {
  const priced = o.nanousd !== null;
  const tokens = o.input === undefined ? null : { input_total: o.input, input_cache_hit: 0, input_cache_miss: o.input, input_cache_write: 0, output: o.output ?? 0, reasoning: null };
  return ev(seq, "model_call", {
    call_id: `mc_${ULID_TAIL(++mc)}`,
    wire: "anthropic_messages",
    provider: "deepseek",
    requested_model: "deepseek-flash",
    upstream_model: "deepseek-flash",
    served_model: "deepseek-flash",
    stream: true,
    request_effort: "low",
    request_tools: [],
    status: 200,
    outcome: o.outcome ?? "ok",
    partial: o.partial ?? false,
    tokens,
    cost: priced && tokens ? { nanousd: o.nanousd ?? 0, price_id: "deepseek-flash", tier: "off_peak" } : null,
    usage_raw: null,
    started_at: "2026-11-05T12:00:00Z",
    ttfb_ms: 100,
    duration_ms: 500,
    request_bytes: 10,
    response_bytes: 20,
    error: null,
  }, { actor: "node" });
}

export function mcpCall(seq: number, outcome: string): Event {
  return ev(seq, "mcp_call", {
    call_id: `hc_${ULID_TAIL(++mc)}`,
    server: "tickets",
    tool: "ticket",
    exposed_as: "tickets__ticket",
    arguments: { nonce: "n" },
    verdict: outcome === "denied" ? "deny" : "allow",
    policy: { registry_version: 4, rule_id: null },
    outcome,
    result: null,
    server_pid: 1,
    duration_ms: 3,
    error: null,
  }, { actor: "node" });
}
