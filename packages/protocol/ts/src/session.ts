// The §1.3 session reducer. The PWA folds the log with it, and the SessionDO's summary fold is
// tested against it.
import type {
  AgentMessage,
  BoardOp,
  CloseRequest,
  Ping,
  PromptOrigin,
  Spawn,
  SwarmNotice,
  TurnResult,
  Validation,
  ApprovalDecision,
  ApprovalRequest,
  Checkpoint,
  Compiled,
  Epoch,
  EpochMode,
  Event,
  McpCall,
  ModelCall,
  JsonValue,
  NodeId,
  PlacementCandidate,
  PlacementReason,
  PushedRef,
  RequestId,
  Seq,
  SessionId,
  SessionState,
  ToolCallId,
  ToolCallPatch,
  ToolStatus,
  Usage,
  Vcs,
} from "./generated/index.ts";

export interface ToolCallState {
  tool_call_id: ToolCallId;
  created: boolean;
  title?: string;
  kind?: string;
  status?: ToolStatus;
  raw_input?: JsonValue;
  content?: JsonValue;
  first_seq: Seq;
}

export interface ApprovalState {
  request: ApprovalRequest;
  decision: ApprovalDecision | null;
  closed: "session_ended" | null;
  seq: Seq;
}

export type Block =
  | { kind: "prompt"; seq: Seq; text: string; origin: PromptOrigin }
  | { kind: "spawn"; seq: Seq; spawn: Spawn }
  | { kind: "result"; seq: Seq; result: TurnResult }
  | { kind: "agent_message"; seq: Seq; message: AgentMessage }
  | { kind: "ping"; seq: Seq; ping: Ping }
  | { kind: "validation"; seq: Seq; validation: Validation }
  | { kind: "board"; seq: Seq; op: BoardOp }
  | { kind: "swarm"; seq: Seq; notice: SwarmNotice }
  | { kind: "close_request"; seq: Seq; close: CloseRequest }
  | { kind: "message"; channel: "answer" | "thought"; seqs: [Seq, Seq]; text: string }
  | { kind: "tool"; tool_call_id: ToolCallId; first_seq: Seq }
  | { kind: "approval"; request_id: RequestId; seq: Seq }
  | { kind: "checkpoint"; seq: Seq; commit: string; vcs: Vcs; pushed: PushedRef | null }
  | { kind: "placement"; seq: Seq; node: NodeId; previous: NodeId | null; reason: PlacementReason; candidates: PlacementCandidate[] }
  | { kind: "epoch"; seq: Seq; epoch: Epoch; primary: string; mode: EpochMode; previous: Epoch | null }
  | { kind: "error"; seq: Seq; message: string };

export interface SessionView {
  session: SessionId;
  state: SessionState;
  title: string;
  last_seq: Seq;
  blocks: Block[];
  tool_calls: Record<ToolCallId, ToolCallState>;
  approvals: Record<RequestId, ApprovalState>;
  cancel_requested: boolean;
  usage: Usage | null;
  checkpoints: Checkpoint[];
  late_events: number;
  unknown_events: number;
  spend: Spend;
  mcp_calls: { ok: number; denied: number; failed: number };
  compiled: Compiled | null;
  /** The last turn number a `status` carried. */
  turn: number;
  children: Spawn[];
  /** A `close_request` with reason `killed` or `limit` and no terminal status yet. */
  killing: boolean;
  /** Tool calls the harness flagged as its own sub-agents: visible only partly. */
  native_subagents: ToolCallId[];
  /** The node of the latest `placement`; null before any (M1 to M3 sessions name theirs in the summary). */
  node: NodeId | null;
  /** Every `epoch` event; one without `mode` (M1 to M3) reads as `initial`. Hand-offs and forces also get a block. */
  epochs: { seq: Seq; epoch: Epoch; primary: string; mode: EpochMode; previous: Epoch | null }[];
}

/** Gateway truth, folded from `model_call`. A `harness_login` session (M3) reports `harness_reported`. */
export interface Spend {
  source: "gateway" | "harness_reported";
  calls: number;
  priced_calls: number;
  partial_calls: number;
  nanousd: number;
  input_tokens: number;
  output_tokens: number;
}

export const NO_SPEND: Spend = { source: "gateway", calls: 0, priced_calls: 0, partial_calls: 0, nanousd: 0, input_tokens: 0, output_tokens: 0 };

export function addModelCall(s: Spend, c: ModelCall): Spend {
  return {
    ...s,
    calls: s.calls + 1,
    priced_calls: s.priced_calls + (c.cost ? 1 : 0),
    partial_calls: s.partial_calls + (c.partial ? 1 : 0),
    nanousd: s.nanousd + (c.cost?.nanousd ?? 0),
    input_tokens: s.input_tokens + (c.tokens?.input_total ?? 0),
    output_tokens: s.output_tokens + (c.tokens?.output ?? 0),
  };
}

function addMcpCall(m: SessionView["mcp_calls"], c: McpCall): SessionView["mcp_calls"] {
  if (c.outcome === "ok") return { ...m, ok: m.ok + 1 };
  if (c.outcome === "denied" || c.outcome === "declined") return { ...m, denied: m.denied + 1 };
  return { ...m, failed: m.failed + 1 };
}

export const TERMINAL: ReadonlySet<SessionState> = new Set<SessionState>(["done", "failed", "cancelled"]);

export function emptyView(session: SessionId): SessionView {
  return {
    session,
    state: "queued",
    title: "",
    last_seq: 0 as Seq,
    blocks: [],
    tool_calls: {},
    approvals: {},
    cancel_requested: false,
    usage: null,
    checkpoints: [],
    late_events: 0,
    unknown_events: 0,
    spend: NO_SPEND,
    mcp_calls: { ok: 0, denied: 0, failed: 0 },
    compiled: null,
    turn: 0,
    children: [],
    killing: false,
    native_subagents: [],
    node: null,
    epochs: [],
  };
}

export function pendingApprovals(v: SessionView): ApprovalState[] {
  return Object.values(v.approvals).filter((a) => a.decision === null && a.closed === null);
}

const TOOL_FIELDS = ["title", "kind", "status", "raw_input", "content"] as const;

function toolFields(p: Pick<ToolCallState, (typeof TOOL_FIELDS)[number]>): Partial<ToolCallState> {
  const out: Partial<Record<(typeof TOOL_FIELDS)[number], unknown>> = {};
  for (const k of TOOL_FIELDS) if (p[k] !== undefined) out[k] = p[k];
  return out as Partial<ToolCallState>;
}

/** A create may arrive after its patches; patches are later in intent, so their fields win. */
function foldTool(v: SessionView, seq: Seq, p: ToolCallPatch): SessionView {
  const prev = v.tool_calls[p.tool_call_id];
  const fields = toolFields(p);
  const next: ToolCallState = prev
    ? p.op === "create"
      ? { ...prev, ...fields, ...toolFields(prev), created: true }
      : { ...prev, ...fields }
    : { tool_call_id: p.tool_call_id, created: p.op === "create", first_seq: seq, ...fields };
  return {
    ...v,
    tool_calls: { ...v.tool_calls, [p.tool_call_id]: next },
    blocks: prev ? v.blocks : [...v.blocks, { kind: "tool", tool_call_id: p.tool_call_id, first_seq: seq }],
  };
}

function closeAll(approvals: SessionView["approvals"]): SessionView["approvals"] {
  const out: SessionView["approvals"] = {};
  for (const [id, a] of Object.entries(approvals)) out[id as RequestId] = a.decision === null && a.closed === null ? { ...a, closed: "session_ended" } : a;
  return out;
}

type Step = { [T in Event["type"]]: (v: SessionView, e: Extract<Event, { type: T }>) => SessionView };

/** One row per event type; `state` changes only in `status`, `approval_request` and `approval`. */
const STEP: Step = {
  epoch: (v, e) => {
    const mark = { seq: e.seq, epoch: e.payload.epoch, primary: e.payload.primary, mode: e.payload.mode ?? "initial", previous: e.payload.previous ?? null };
    const next = { ...v, epochs: [...v.epochs, mark] };
    return mark.mode === "initial" ? next : { ...next, blocks: [...v.blocks, { kind: "epoch", ...mark }] };
  },
  prompt: (v, e) => ({
    ...v,
    title: v.title || (e.payload.text.split("\n")[0] ?? "").slice(0, 80),
    blocks: [...v.blocks, { kind: "prompt", seq: e.seq, text: e.payload.text, origin: e.payload.origin ?? { kind: "human" } }],
  }),
  cancel_request: (v) => ({ ...v, cancel_requested: true }),
  message_chunk: (v, e) => {
    const last = v.blocks.at(-1);
    if (last?.kind === "message" && last.channel === e.payload.channel) {
      const merged: Block = { ...last, seqs: [last.seqs[0], e.seq], text: last.text + e.payload.text };
      return { ...v, blocks: [...v.blocks.slice(0, -1), merged] };
    }
    return { ...v, blocks: [...v.blocks, { kind: "message", channel: e.payload.channel, seqs: [e.seq, e.seq], text: e.payload.text }] };
  },
  tool_call: (v, e) => {
    const next = foldTool(v, e.seq, e.payload);
    return e.payload.native_subagent && !v.native_subagents.includes(e.payload.tool_call_id)
      ? { ...next, native_subagents: [...v.native_subagents, e.payload.tool_call_id] }
      : next;
  },
  tool_result: (v, e) => foldTool(v, e.seq, e.payload),
  usage: (v, e) => ({ ...v, usage: e.payload }),
  approval_request: (v, e) => {
    if (v.approvals[e.payload.request_id]) return v;
    return {
      ...v,
      state: v.state === "running" ? "awaiting_approval" : v.state,
      approvals: { ...v.approvals, [e.payload.request_id]: { request: e.payload, decision: null, closed: null, seq: e.seq } },
      blocks: [...v.blocks, { kind: "approval", request_id: e.payload.request_id, seq: e.seq }],
    };
  },
  approval: (v, e) => {
    const a = v.approvals[e.payload.request_id];
    if (!a || a.decision) return v;
    const next = { ...v, approvals: { ...v.approvals, [e.payload.request_id]: { ...a, decision: e.payload } } };
    return v.state === "awaiting_approval" && pendingApprovals(next).length === 0 ? { ...next, state: "running" } : next;
  },
  workspace: (v, e) => ({
    ...v,
    checkpoints: [...v.checkpoints, e.payload],
    blocks: [...v.blocks, { kind: "checkpoint", seq: e.seq, commit: e.payload.commit, vcs: e.payload.vcs ?? "git", pushed: e.payload.pushed ?? null }],
  }),
  status: (v, e) => {
    const to = e.payload.state;
    const turned = e.payload.turn == null ? v : { ...v, turn: e.payload.turn };
    v = turned;
    if (TERMINAL.has(to)) return { ...v, state: to, approvals: closeAll(v.approvals), killing: false };
    if (to === "running" && pendingApprovals(v).length > 0) return { ...v, state: "awaiting_approval" };
    return { ...v, state: to };
  },
  harness_update: (v) => v,
  error: (v, e) => ({ ...v, blocks: [...v.blocks, { kind: "error", seq: e.seq, message: `${e.payload.where}: ${e.payload.message}` }] }),
  model_call: (v, e) => ({ ...v, spend: addModelCall(v.spend, e.payload) }),
  mcp_call: (v, e) => ({ ...v, mcp_calls: addMcpCall(v.mcp_calls, e.payload) }),
  compiled: (v, e) => ({ ...v, compiled: e.payload }),
  spawn: (v, e) => ({ ...v, children: [...v.children, e.payload], blocks: [...v.blocks, { kind: "spawn", seq: e.seq, spawn: e.payload }] }),
  result: (v, e) => ({ ...v, blocks: [...v.blocks, { kind: "result", seq: e.seq, result: e.payload }] }),
  agent_message: (v, e) => ({ ...v, blocks: [...v.blocks, { kind: "agent_message", seq: e.seq, message: e.payload }] }),
  ping: (v, e) => ({ ...v, blocks: [...v.blocks, { kind: "ping", seq: e.seq, ping: e.payload }] }),
  validation: (v, e) => ({ ...v, blocks: [...v.blocks, { kind: "validation", seq: e.seq, validation: e.payload }] }),
  board: (v, e) => ({ ...v, blocks: [...v.blocks, { kind: "board", seq: e.seq, op: e.payload }] }),
  swarm: (v, e) => ({ ...v, blocks: [...v.blocks, { kind: "swarm", seq: e.seq, notice: e.payload }] }),
  close_request: (v, e) => ({
    ...v,
    killing: v.killing || e.payload.reason === "killed" || e.payload.reason === "limit",
    blocks: [...v.blocks, { kind: "close_request", seq: e.seq, close: e.payload }],
  }),
  placement: (v, e) => ({
    ...v,
    node: e.payload.node,
    blocks: [...v.blocks, { kind: "placement", seq: e.seq, node: e.payload.node, previous: e.payload.previous, reason: e.payload.reason, candidates: e.payload.candidates }],
  }),
  unknown: (v) => v,
};

export function reduceSession(view: SessionView, e: Event): SessionView {
  if (e.seq <= view.last_seq) return view;
  const v = { ...view, last_seq: e.seq };
  if (e.type === "unknown" || e.v > 1) return { ...v, unknown_events: v.unknown_events + 1 };
  if (TERMINAL.has(v.state)) {
    const late = { ...v, late_events: v.late_events + 1 };
    if (e.type === "model_call") return { ...late, spend: addModelCall(late.spend, e.payload) };
    if (e.type === "mcp_call") return { ...late, mcp_calls: addMcpCall(late.mcp_calls, e.payload) };
    return late;
  }
  return (STEP[e.type] as (v: SessionView, e: Event) => SessionView)(v, e);
}
