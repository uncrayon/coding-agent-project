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
