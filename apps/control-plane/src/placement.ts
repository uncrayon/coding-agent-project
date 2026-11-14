// Placement (docs/M4-PLAN.md §1.6): which machine runs a session. One pure function over the
// user's nodes, so every rule and every ineligibility reason is a row in a table test.
import type {
  HarnessId,
  IneligibleWhy,
  ModelSource,
  NodeAllow,
  NodeCapabilities,
  NodeId,
  PlacementCandidate,
  PlacementNeed,
  PlacementReason,
  WorkspaceInfo,
  WorkspaceProviderId,
} from "@alethio/protocol";
import { loginOf, offerRefusal } from "./logins.ts";

/** A node as placement sees it. `caps` is null for a node that has not said hello under M4 code. */
export interface NodeRow {
  node: NodeId;
  name: string;
  caps: NodeCapabilities | null;
  online: boolean;
  last_seen: string | null;
  live_sessions: number;
}

export interface Need {
  harness: HarnessId;
  model: string;
  provider: WorkspaceProviderId;
  /** A node the request or the workspace names; it is chosen when capable and allowed, online or not. */
  pinned: NodeId | null;
  spawner: NodeId | null;
  allowed: NodeAllow;
  /** Never chosen (the node a session is moving away from). */
  exclude: NodeId[];
  /** M5.1: a conversation's later turns go only to a node that runs agent trees. */
  agents?: boolean;
  /** M5.2: absent is the gateway. A login source is placed only where the harness offers it signed in. */
  source?: ModelSource;
  cappedApi?: boolean;
}

export type Placed =
  | { ok: true; node: NodeId; reason: PlacementReason; candidates: PlacementCandidate[] }
  | { ok: false; error: "no_capable_node" | "not_allowed"; candidates: PlacementCandidate[] };

/** An M3 hello lists no workspaces: the git worktree is implied. */
const IMPLIED: WorkspaceInfo[] = [{ provider: "git-worktree", ready: true, detail: null }];

const LOGIN_ROW = (n: NodeRow, need: Need) => {
  const login = loginOf(need.source);
  return login !== null && offerRefusal(n, need.harness, login, need.model) !== null;
};
export function apiRefusal(n: NodeRow, harness: string, model: string): string | null {
  const caps = n.caps;
  if (!caps || !["agents", "leases", "mixed_funding_v1"].every((f) => caps.features?.includes(f))) return "node_upgrade_required";
  const h = caps.harnesses.find((h) => h.id === harness);
  if (!h || h.state !== "ready") return "harness_not_ready";
  if (!h.models.includes(model)) return "model_not_supported_by_harness";
  const route = caps.gateway.models.find((m) => m.id === model);
  if (!route) return "model_not_configured";
  if (!route.available) return "provider_key_missing";
  if (!route.price) return "model_price_missing";
  if (route.required_request_reserve_nanousd === undefined || !Number.isSafeInteger(route.required_request_reserve_nanousd) || route.required_request_reserve_nanousd <= 0) return "request_reserve_unavailable";
  return null;
}

const harnessOf = (n: NodeRow, need: Need) => n.caps?.harnesses.find((h) => h.id === need.harness);
const workspaceOf = (n: NodeRow, need: Need) => (n.caps ? (n.caps.workspaces ?? IMPLIED).find((w) => w.provider === need.provider) : undefined);

/**
 * Why a node cannot take the session, first failing row wins. A node with unknown capabilities
 * passes the capability rows: it can only be chosen when pinned, and the node itself refuses a job
 * it cannot run.
 */
const CHECKS: readonly [IneligibleWhy, (n: NodeRow, need: Need) => boolean][] = [
  ["not_allowed", (n, need) => need.allowed !== "any" && !need.allowed.includes(n.node)],
  ["harness_missing", (n, need) => n.caps !== null && !harnessOf(n, need)],
  // IneligibleWhy has no value for a missing feature; a node whose harness cannot take later turns lacks the harness this session needs.
  ["harness_missing", (n, need) => need.agents === true && n.caps !== null && !(n.caps.features ?? []).includes("agents")],
  ["harness_not_ready", (n, need) => harnessOf(n, need) !== undefined && harnessOf(n, need)!.state !== "ready"],
  // IneligibleWhy has no value for a login; the refusal in words is firstRefusal's (logins.ts).
  ["harness_not_ready", LOGIN_ROW],
  ["harness_not_ready", (n, need) => need.cappedApi === true && apiRefusal(n, need.harness, need.model) !== null],
  ["workspace_missing", (n, need) => n.caps !== null && !workspaceOf(n, need)],
  ["workspace_not_ready", (n, need) => workspaceOf(n, need) !== undefined && !workspaceOf(n, need)!.ready],
  ["offline", (n) => !n.online],
  ["busy", (n) => n.caps?.max_live_sessions !== undefined && n.live_sessions >= n.caps.max_live_sessions],
];
const CAPABILITY = new Set<IneligibleWhy>(["harness_missing", "harness_not_ready", "workspace_missing", "workspace_not_ready"]);

function whys(n: NodeRow, need: Need): IneligibleWhy[] {
  return CHECKS.filter(([, failing]) => failing(n, need)).map(([why]) => why);
}

/** The machines that could run a login create but for the login itself: the pool its refusal is read from. */
export function loginCandidates(need: Need, nodes: NodeRow[]): NodeRow[] {
  const blocking = CHECKS.filter(([why, failing]) => failing !== LOGIN_ROW && (CAPABILITY.has(why) || why === "not_allowed"));
  return nodes.filter((n) => n.caps !== null && !need.exclude.includes(n.node) && (need.pinned === null || n.node === need.pinned) && !blocking.some(([, failing]) => failing(n, need)));
}

export function place(need: Need, nodes: NodeRow[]): Placed {
  const rows = nodes.map((n) => ({ n, whys: whys(n, need) }));
  const candidates: PlacementCandidate[] = rows.map(({ n, whys }) => ({ node: n.node, name: n.name, eligible: whys.length === 0, why: whys[0] ?? null }));
  const capable = (w: IneligibleWhy[]) => !w.some((x) => CAPABILITY.has(x));
  const allowed = (w: IneligibleWhy[]) => !w.includes("not_allowed");
  const choosable = rows.filter(({ n, whys }) => capable(whys) && allowed(whys) && n.caps !== null && !need.exclude.includes(n.node));
  const runnable = choosable.filter(({ whys }) => !whys.includes("offline") && !whys.includes("busy"));
  const placed = (node: NodeId, reason: PlacementReason): Placed => ({ ok: true, node, reason, candidates });

  if (need.pinned !== null) {
    const pinned = rows.find(({ n }) => n.node === need.pinned);
    if (pinned && capable(pinned.whys) && allowed(pinned.whys)) return placed(pinned.n.node, pinned.n.node === need.spawner ? "same_as_spawner" : "requested");
    return { ok: false, error: pinned && !allowed(pinned.whys) ? "not_allowed" : "no_capable_node", candidates };
  }
  const spawner = runnable.find(({ n }) => n.node === need.spawner);
  if (spawner) return placed(spawner.n.node, "same_as_spawner");
  const fewest = runnable.slice().sort((a, b) => a.n.live_sessions - b.n.live_sessions || (a.n.name < b.n.name ? -1 : a.n.name > b.n.name ? 1 : 0))[0];
  if (fewest) return placed(fewest.n.node, "capability");
  const recent = choosable.filter(({ whys }) => whys.includes("offline")).sort((a, b) => (b.n.last_seen ?? "").localeCompare(a.n.last_seen ?? ""))[0];
  if (recent) return placed(recent.n.node, "capability");
  const onlyDisallowed = rows.some(({ n, whys }) => capable(whys) && !allowed(whys) && n.caps !== null);
  return { ok: false, error: onlyDisallowed ? "not_allowed" : "no_capable_node", candidates };
}

/** The `need` part of a `placement` event. */
export const needOf = (need: Need): PlacementNeed => ({ harness: need.harness, model: need.model, provider: need.provider, source: need.source ?? { kind: "gateway" } });

/** One line for a refusal: each ineligible machine and why. */
export function refusal(p: Extract<Placed, { ok: false }>): string {
  const why = p.candidates.filter((c) => !c.eligible).map((c) => `${c.name}: ${c.why}`);
  return why.length ? why.join(", ") : "no machine is enrolled";
}
