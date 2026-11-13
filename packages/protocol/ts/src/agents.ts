// Agent-graph shapes that only the control plane and the PWA read (M3). The wire shapes the node
// also handles are generated from Rust; these travel between the control plane and the PWA, or
// inside JSON fields the node never looks at (`AgentMessage.message`, `from`, `by`).
import type {
  A2aName,
  AgentName,
  ApiHelpers,
  ApprovalFloor,
  Budget,
  DeviceId,
  HarnessId,
  ProfileName,
  SessionId,
  SessionState,
  TreeLimits,
  WorkspaceMode,
} from "./generated/index.ts";

export type Party =
  | { kind: "agent"; name: AgentName; session: SessionId; harness: HarnessId }
  | { kind: "swarm" }
  | { kind: "validator"; validator: "communication" | "response" }
  | { kind: "a2a_client"; endpoint: A2aName }
  | { kind: "a2a_agent"; agent: A2aName }
  | { kind: "user"; device: DeviceId };

export type MessageKind = "request" | "inform" | "result" | "claim" | "ping";

/** A2A's part model (§8.7). A file is a reference into a worktree, never content. */
export type Part = { kind: "text"; text: string } | { kind: "data"; data: unknown } | { kind: "file_ref"; path: string; commit: string | null };

/** A2A's message model, used for every message inside a tree. */
export interface A2aMessage {
  message_id: string;
  role: "user" | "agent";
  parts: Part[];
  context_id: SessionId;
  task_id: SessionId | null;
  metadata: { kind: MessageKind; causation: string | null; ttl_s: number | null };
}

export type A2aTaskState = "submitted" | "working" | "input_required" | "completed" | "canceled" | "failed" | "rejected" | "auth_required";

export interface Spent {
  tokens: number;
  nanousd: number;
  wall_ms: number;
}

export type ResultVerdict = "accept" | "accept_unchecked" | "escalate" | "failed" | "killed";

export interface BudgetRefusal {
  reason: string;
  scope: "session" | "tree";
  limit: "tokens" | "nanousd" | null;
  spent: number | null;
  cap: number | null;
}

export interface AgentStatus {
  budget_refusal?: BudgetRefusal;
  name: AgentName;
  session: SessionId;
  harness: HarnessId;
  model: string;
  depth: number;
  state: SessionState;
  task: A2aTaskState;
  turn: number;
  spent: Spent;
  subtree_spent: Spent;
  budget: Budget;
  result: { text: string; verdict: ResultVerdict; rounds: number } | null;
  killing: boolean;
}

export interface TreeAgent extends AgentStatus {
  parent: AgentName | null;
  profile: ProfileName | null;
  workspace: WorkspaceMode | null;
  pending_approvals: number;
  last_progress_at: string;
  native_subagents: number;
}

export interface WaitEdge {
  from: AgentName;
  to: AgentName;
  kind: "wait" | "inbox";
  since: string;
}

export interface TreeView {
  api_helpers?: ApiHelpers;
  root: SessionId;
  floor: ApprovalFloor;
  limits: TreeLimits;
  spent: Spent;
  /** Preorder. */
  agents: TreeAgent[];
  waits: WaitEdge[];
}

export type TaskStatus = "open" | "in_progress" | "done" | "blocked";

export interface BoardTask {
  id: string;
  title: string;
  status: TaskStatus;
  claimed_by: AgentName | null;
  files: string[];
  note: string;
  version: number;
  label: "flagged" | null;
}

export interface BoardView {
  version: number;
  tasks: BoardTask[];
  decisions: { key: string; text: string; by: AgentName; version: number; label: "flagged" | null }[];
  contracts: { name: string; body: string; by: AgentName; version: number; label: "flagged" | null }[];
}

export interface KillRequest {
  agent: AgentName;
  client_request_id: string;
}
