// Tree limits and the budget rule (M3 §1.2), pure. SwarmDO is the only caller; the arithmetic
// lives here so it is tested by table.
import type { ApprovalFloor, Budget, HarnessId, TreeLimits } from "@alethio/protocol";

export const DEFAULT_LIMITS: TreeLimits = {
  budget: { tokens: 4_000_000, nanousd: 100_000_000, wall_ms: 3_600_000 },
  max_depth: 3,
  max_fanout: 8,
  max_agents: 16,
  max_pair_rounds: 20,
  max_turns: 8,
  send_back_rounds: 2,
  stuck_after_ms: 300_000,
  coordination_budget_pct: 10,
};

/**
 * An inbound A2A tree: one agent, five cents, ten minutes (M3 §1.8 said a cent; under M4's hard
 * reservation a cent does not admit one Claude Code call, whose 50 KB request reserves as cache misses).
 */
export const INBOUND_LIMITS: TreeLimits = { ...DEFAULT_LIMITS, budget: { tokens: 500_000, nanousd: 50_000_000, wall_ms: 600_000 }, max_depth: 0, max_agents: 1 };

export const LIMITS_MAX = {
  budget: { tokens: 20_000_000, nanousd: 2_000_000_000, wall_ms: 86_400_000 },
  max_depth: 4,
  max_fanout: 8,
  max_agents: 32,
  max_pair_rounds: 100,
  max_turns: 32,
  send_back_rounds: 5,
  stuck_after_ms: 3_600_000,
  coordination_budget_pct: 25,
} as const;

const COUNTS = ["max_fanout", "max_agents", "max_pair_rounds", "max_turns", "send_back_rounds", "coordination_budget_pct"] as const;

/** Null when `l` is within the server's ceilings and floors, else why not. */
export function limitsProblem(l: TreeLimits): string | null {
  for (const k of COUNTS) if (l[k] < 1 || l[k] > LIMITS_MAX[k]) return `${k} must be 1 to ${LIMITS_MAX[k]}`;
  if (l.max_depth > LIMITS_MAX.max_depth) return `max_depth must be 0 to ${LIMITS_MAX.max_depth}`;
  if (l.stuck_after_ms < 10_000 || l.stuck_after_ms > LIMITS_MAX.stuck_after_ms) return `stuck_after_ms must be 10000 to ${LIMITS_MAX.stuck_after_ms}`;
  for (const k of ["tokens", "nanousd", "wall_ms"] as const) {
    const v = l.budget[k];
    if (v !== null && (v < 1 || v > LIMITS_MAX.budget[k])) return `budget.${k} must be at most ${LIMITS_MAX.budget[k]}`;
  }
  if (l.budget.wall_ms === null) return "the root's budget.wall_ms may not be null, so every tree ends";
  if (l.budget.wall_ms < 10_000) return "budget.wall_ms must be at least 10000";
  return null;
}

/** The floors each harness's launch config enforces (M3 P0); the node holds the same table. */
const FLOORS: Record<string, ApprovalFloor[]> = {
  "claude-code": ["per_tool", "escalation", "none"],
  codex: ["escalation", "none"],
  dsh: ["none"],
  pi: ["none"],
};

export const enforces = (harness: HarnessId, floor: ApprovalFloor) => (FLOORS[harness] ?? []).includes(floor);

export interface Spent {
  tokens: number;
  nanousd: number;
  wall_ms: number;
}

export type Dim = "tokens" | "nanousd" | "wall_ms";
export const DIMS: Dim[] = ["tokens", "nanousd", "wall_ms"];

/** One agent as the budget rule sees it: its own cap and its subtree's spend. */
export interface Capped {
  budget: Budget;
  subtree: Spent;
}

/**
 * The room a session has in each dimension: the minimum over itself and its ancestors with a cap
 * of `cap - subtree spent` (§1.2). `chain` runs from the session up to the root. Null: no cap.
 */
export function room(chain: Capped[]): Budget {
  const out: Budget = { tokens: null, nanousd: null, wall_ms: null };
  for (const d of DIMS) {
    for (const a of chain) {
      const cap = a.budget[d];
      if (cap === null) continue;
      const left = Math.max(0, cap - a.subtree[d]);
      out[d] = out[d] === null ? left : Math.min(out[d]!, left);
    }
  }
  return out;
}

/** The first dimension in which `want` exceeds `have`, if any. A null `want` reserves nothing. */
export function exceeds(want: Budget, have: Budget): Dim | null {
  return DIMS.find((d) => want[d] !== null && have[d] !== null && want[d]! > have[d]!) ?? null;
}

/**
 * The cap closest to its limit in `chain` (self first): the one a call the node refused for budget
 * ran into, since the node's reservation refuses a call before its spend reaches the cap.
 */
export function tightestCap(chain: Capped[], dims: Dim[] = ["tokens", "nanousd"]): { at: number; dim: Dim; spent: number; cap: number } | null {
  let best: { at: number; dim: Dim; spent: number; cap: number } | null = null;
  let most = -1;
  for (let at = 0; at < chain.length; at++) {
    for (const dim of dims) {
      const cap = chain[at]!.budget[dim];
      if (cap === null || cap <= 0) continue;
      const spent = chain[at]!.subtree[dim];
      if (spent / cap > most) (most = spent / cap), (best = { at, dim, spent, cap });
    }
  }
  return best;
}

/** The index in `chain` (self first) of the lowest agent whose cap the subtree spend has reached. */
export function capReached(chain: Capped[], dims: Dim[] = ["tokens", "nanousd"]): { at: number; dim: Dim; spent: number; cap: number } | null {
  for (let i = 0; i < chain.length; i++) {
    for (const d of dims) {
      const cap = chain[i]!.budget[d];
      if (cap !== null && chain[i]!.subtree[d] >= cap) return { at: i, dim: d, spent: chain[i]!.subtree[d], cap };
    }
  }
  return null;
}
