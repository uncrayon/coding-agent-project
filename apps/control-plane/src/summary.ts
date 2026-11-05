// The slice of the §1.3 session state machine that the session list needs. The SessionDO stores
// this fold in meta instead of the full SessionView, whose tool payloads grow with the session.
// test/summary.test.ts holds it equal to reduceSession on state, title and pending approvals.
import type { Event, RequestId, SessionState } from "@alethio/protocol";

export interface Fold {
  state: SessionState | null;
  title: string;
  pending: RequestId[];
  last_seq: number;
  updated_at: string;
}

export const EMPTY: Fold = { state: null, title: "", pending: [], last_seq: 0, updated_at: "" };

const TERMINAL: ReadonlySet<SessionState | null> = new Set(["done", "failed", "cancelled"]);
export const isTerminal = (s: SessionState | null) => TERMINAL.has(s);

type Step = { [T in Event["type"]]?: (f: Fold, e: Extract<Event, { type: T }>) => Partial<Fold> };

const STEPS: Step = {
  epoch: (f) => (f.state === null ? { state: "queued" } : {}),
  prompt: (f, e) => (f.title ? {} : { title: (e.payload.text.split("\n")[0] ?? "").slice(0, 80) }),
  status: (f, e) => (TERMINAL.has(e.payload.state) ? { state: e.payload.state, pending: [] } : { state: e.payload.state }),
  approval_request: (f, e) => ({
    pending: [...f.pending, e.payload.request_id],
    state: f.state === "running" ? "awaiting_approval" : f.state,
  }),
  approval: (f, e) => {
    const pending = f.pending.filter((r) => r !== e.payload.request_id);
    return { pending, state: f.state === "awaiting_approval" && pending.length === 0 ? "running" : f.state };
  },
};

export function step(f: Fold, e: Event): Fold {
  if (e.seq <= f.last_seq) return f;
  const placed = { ...f, last_seq: e.seq, updated_at: e.ts };
  if (isTerminal(f.state) || e.v > 1) return placed;
  const fn = STEPS[e.type] as ((f: Fold, e: Event) => Partial<Fold>) | undefined;
  return fn ? { ...placed, ...fn(f, e) } : placed;
}
