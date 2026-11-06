// Placement (docs/M4-PLAN.md §1.6): the pure rule table, then the same rules end to end on real
// workerd with three scripted nodes: creates with node null, spawns by name and `any`, the tree's
// machine allow-list, the shared-remote rule and the fork base that only the node's frame carries.
import type { ForkRef, HarnessId, NodeCapabilities, NodeId, SessionId, WorkspaceInfo } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { AGENT_CAPABILITIES, FakeNode } from "../dev/fake-node.ts";
import { place, type Need, type NodeRow } from "../src/placement.ts";
import { claimNode, events, freePort, paired, stack, until, type Paired, type Stack } from "./lib.ts";

const PORT = await freePort();
const LIMITS = {
  budget: { tokens: null, nanousd: 50_000_000, wall_ms: 3_600_000 },
  max_depth: 2,
  max_fanout: 4,
  max_agents: 16,
  max_pair_rounds: 20,
  max_turns: 8,
  send_back_rounds: 1,
  stuck_after_ms: 300_000,
  coordination_budget_pct: 10,
};
const BASE = "0123456789abcdef0123456789abcdef01234567";
const FORK = { repo: "app", base: BASE } as ForkRef;
const WORKSPACES: WorkspaceInfo[] = [
  { provider: "git-worktree", ready: true, detail: null },
  { provider: "repo", ready: true, detail: null },
];

/** A node running only `harnesses` (each ready), with the given workspaces. */
function caps(harnesses: string[], workspaces: WorkspaceInfo[] = WORKSPACES, max = 12): NodeCapabilities {
  return {
    ...AGENT_CAPABILITIES,
    harnesses: AGENT_CAPABILITIES.harnesses.filter((h) => harnesses.includes(h.id)),
    workspaces,
    max_live_sessions: max,
  };
}

const id = (n: number) => `node:0000000000000000000000000${n}` as NodeId;
const row = (n: number, o: Partial<NodeRow> = {}): NodeRow => ({ node: id(n), name: `n${n}`, caps: caps(["claude-code", "codex"]), online: true, last_seen: "2026-11-05T00:00:00.000Z", live_sessions: 0, ...o });
const need = (o: Partial<Need> = {}): Need => ({ harness: "codex" as HarnessId, model: "deepseek-flash", provider: "git-worktree", pinned: null, spawner: null, allowed: "any", exclude: [], ...o });

describe("placement rules", () => {
  test("placement rule 1: a pinned node that is capable and allowed wins, even offline", () => {
    const p = place(need({ pinned: id(2) }), [row(1), row(2, { online: false })]);
    assert.deepEqual(p.ok && [p.node, p.reason], [id(2), "requested"]);
    const refused = place(need({ pinned: id(2), allowed: [id(1)] }), [row(1), row(2)]);
    assert.deepEqual(!refused.ok && refused.error, "not_allowed");
    const incapable = place(need({ pinned: id(2), harness: "dsh" as HarnessId }), [row(1), row(2)]);
    assert.deepEqual(!incapable.ok && incapable.error, "no_capable_node");
  });

  test("placement rule 2: the spawner's node when capable, allowed and online", () => {
    const p = place(need({ spawner: id(2) }), [row(1), row(2, { live_sessions: 5 })]);
    assert.deepEqual(p.ok && [p.node, p.reason], [id(2), "same_as_spawner"]);
    const offline = place(need({ spawner: id(2) }), [row(1), row(2, { online: false })]);
    assert.deepEqual(offline.ok && [offline.node, offline.reason], [id(1), "capability"]);
  });

  test("placement rule 3: the online capable node with the fewest live sessions, ties by name", () => {
    const p = place(need(), [row(1, { live_sessions: 2 }), row(2, { live_sessions: 1 }), row(3, { live_sessions: 1 })]);
    assert.deepEqual(p.ok && [p.node, p.reason], [id(2), "capability"]);
  });

  test("placement rule 4: the capable offline node seen most recently, which queues", () => {
    const p = place(need(), [row(1, { online: false, last_seen: "2026-11-05T01:00:00.000Z" }), row(2, { online: false, last_seen: "2026-11-05T02:00:00.000Z" })]);
    assert.deepEqual(p.ok && [p.node, p.reason], [id(2), "capability"]);
  });

  test("placement rule 5: otherwise no_capable_node, or not_allowed when only disallowed nodes are capable", () => {
    const none = place(need({ harness: "dsh" as HarnessId }), [row(1), row(2)]);
    assert.deepEqual(!none.ok && none.error, "no_capable_node");
    const outside = place(need({ allowed: [id(1)] }), [row(1, { caps: caps(["claude-code"]) }), row(2)]);
    assert.deepEqual(!outside.ok && outside.error, "not_allowed");
  });

  test("placement excludes a node it moves away from", () => {
    const p = place(need({ exclude: [id(1)] }), [row(1), row(2, { online: false })]);
    assert.deepEqual(p.ok && p.node, id(2));
  });

  const whyOf = (n: NodeRow, o: Partial<Need> = {}) => place(need(o), [n]).candidates[0]!.why;
  test("placement why not_allowed", () => assert.equal(whyOf(row(1), { allowed: [id(2)] }), "not_allowed"));
  test("placement why harness_missing", () => assert.equal(whyOf(row(1, { caps: caps(["claude-code"]) })), "harness_missing"));
  test("placement why harness_not_ready", () => {
    const c = caps(["codex"]);
    assert.equal(whyOf(row(1, { caps: { ...c, harnesses: c.harnesses.map((h) => ({ ...h, state: "not_installed" as const })) } })), "harness_not_ready");
  });
  test("placement why workspace_missing", () => assert.equal(whyOf(row(1), { provider: "dolt" }), "workspace_missing"));
  test("placement why workspace_not_ready", () => assert.equal(whyOf(row(1, { caps: caps(["codex"], [{ provider: "container", ready: false, detail: "no image" }]) }), { provider: "container" }), "workspace_not_ready"));
  test("placement why busy", () => assert.equal(whyOf(row(1, { caps: caps(["codex"], WORKSPACES, 1), live_sessions: 1 })), "busy"));
  test("placement why offline", () => assert.equal(whyOf(row(1, { online: false })), "offline"));
  test("placement: an M3 hello implies the git worktree; model plays no part", () => {
    const { workspaces: _w, ...m3 } = caps(["codex"]);
    const c = place(need({ model: "a-model-no-node-lists" }), [row(1, { caps: m3 })]).candidates[0]!;
    assert.deepEqual([c.eligible, c.why], [true, null]);
  });
});

describe("placement and nodes on workerd", () => {
  let s: Stack;
  let p: Paired;
  const fakes: FakeNode[] = [];
  const nodes: Record<string, NodeId> = {};

  async function enroll(name: string): Promise<{ node: NodeId; token: string }> {
    const code = await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } });
    assert.equal(code.status, 200, JSON.stringify(code.body));
    const n = await claimNode(s, code.body.code, name);
    assert.equal(n.res.status, 200, JSON.stringify(n.res.body));
    return { node: n.node as NodeId, token: n.token };
  }

  async function connect(node: NodeId, token: string, name: string, c: NodeCapabilities): Promise<FakeNode> {
    const f = await FakeNode.connect(s.url, token, node);
    await f.hello(name, c);
    fakes.push(f);
    return f;
  }

  const fake = (name: string) => fakes.find((f) => f.node === nodes[name])!;

  async function create(body: Record<string, unknown>) {
    return s.api("/api/sessions", {
      cookie: p.cookie,
      body: { client_request_id: `crq-${Math.random()}`, prompt: "lead", harness: "claude-code", model: "deepseek-flash", limits: LIMITS, approval_floor: "none", ...body },
    });
  }

  /** A root its node has started: queued, then starting and running. */
  async function root(body: Record<string, unknown>, on: string): Promise<SessionId> {
    const r = await create(body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const session = r.body.session as SessionId;
    const job = await fake(on).job(session);
    fake(on).ack(job);
    await fake(on).emit(session, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
    return session;
  }

  const spawnArgs = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    harness: "codex",
    model: "deepseek-flash",
    workspace: "fork",
    brief: { goal: "do it", acceptance: [{ id: "c1", text: "done" }], report: "one line" },
    ...extra,
  });

  before(async () => {
    s = await stack(PORT, { ALETHIO_CP_ID: "local", ALETHIO_CP_INDEX: "1", ALETHIO_CP_URL: `http://127.0.0.1:${PORT}` });
    p = await paired(s);
    nodes.n1 = p.node as NodeId;
    const n2 = await enroll("n2");
    const n3 = await enroll("n3");
    nodes.n2 = n2.node;
    nodes.n3 = n3.node;
    await connect(nodes.n1, p.token, "laptop", caps(["claude-code", "dsh"]));
    await connect(n2.node, n2.token, "n2", caps(["claude-code", "codex"]));
    await connect(n3.node, n3.token, "n3", caps(["claude-code", "codex"]));
  });

  after(async () => {
    for (const f of fakes) f.close();
    await s?.stop();
  });

  test("nodes: duplicate node name at enroll is 409", async () => {
    const code = await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } });
    const dup = await claimNode(s, code.body.code, "n2");
    assert.equal(dup.res.status, 409);
    assert.equal(dup.res.body.error, "name_taken");
    const again = await claimNode(s, code.body.code, "n4");
    assert.equal(again.res.status, 200, "the refused claim left the code usable");
  });

  test("placement: create with node null picks the only node with the harness", async () => {
    const r = await create({ node: null, harness: "dsh", repo: { provider: "remote", repo: "app", base: "refs/heads/main" } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const session = r.body.session as SessionId;
    const job = await fake("n1").job(session);
    fake("n1").ack(job);
    const placement = (await events(s, p, session)).find((e) => e.type === "placement");
    assert.equal(placement.payload.node, nodes.n1);
    assert.equal(placement.payload.reason, "capability");
    assert.deepEqual(
      placement.payload.candidates.map((c: { name: string; why: string | null }) => [c.name, c.why]),
      [
        ["laptop", null],
        ["n2", "harness_missing"],
        ["n3", "harness_missing"],
        ["n4", "offline"],
      ],
    );
  });

  test("placement: create names no node nobody can run", async () => {
    const r = await create({ node: null, harness: "pi", repo: { provider: "remote", repo: "app", base: "refs/heads/main" } });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "no_capable_node");
  });

  test("placement: a node-bound workspace on another node is 400", async () => {
    const r = await create({ node: nodes.n2, repo: { provider: "node_local", node: nodes.n1, name: "scratch" } });
    assert.equal(r.status, 400);
  });

  test("placement: spawn node any picks the online capable node with fewest sessions", async () => {
    const busy = await root({ node: nodes.n2, harness: "codex", repo: { provider: "node_local", node: nodes.n2, name: "scratch" } }, "n2");
    assert.ok(busy);
    const lead = await root({ node: nodes.n1, nodes: "any", repo: { provider: "remote", repo: "app", base: "refs/heads/main" } }, "n1");
    const reply = await fake("n1").coord(lead, "agents__spawn", spawnArgs("any-child", { node: "any" }), undefined, 30_000, FORK);
    assert.equal(reply.ok, true, reply.text);
    const child = (reply.data as { session: SessionId }).session;
    const job = await fake("n3").job(child);
    fake("n3").ack(job);
    const placement = (await events(s, p, child)).find((e) => e.type === "placement");
    assert.deepEqual([placement.payload.node, placement.payload.reason], [nodes.n3, "capability"]);
    assert.equal(placement.payload.candidates.find((c: { node: string }) => c.node === nodes.n1).why, "harness_missing");
  });

  test("placement: spawn outside the tree allow-list is not_allowed", async () => {
    const lead = await root({ node: nodes.n1, repo: { provider: "remote", repo: "app", base: "refs/heads/main" } }, "n1");
    const reply = await fake("n1").coord(lead, "agents__spawn", spawnArgs("outside", { node: "n2" }), undefined, 30_000, FORK);
    assert.deepEqual([reply.ok, reply.code], [false, "not_allowed"], reply.text);
  });

  test("placement: cross-node spawn from a node_local spawner is not_allowed", async () => {
    const lead = await root({ node: nodes.n1, nodes: "any", repo: { provider: "node_local", node: nodes.n1, name: "scratch" } }, "n1");
    const reply = await fake("n1").coord(lead, "agents__spawn", spawnArgs("far", { node: "n2" }));
    assert.deepEqual([reply.ok, reply.code], [false, "not_allowed"], reply.text);
    assert.match(reply.text, /not on a shared remote/);
  });

  test("placement: cross-node fork from a remote spawner creates a remote child at the frame's base", async () => {
    const lead = await root({ node: nodes.n1, nodes: [nodes.n1, nodes.n2], repo: { provider: "remote", repo: "app", base: "refs/heads/main" } }, "n1");
    const reply = await fake("n1").coord(lead, "agents__spawn", spawnArgs("remote-kid", { node: "n2" }), undefined, 30_000, FORK);
    assert.equal(reply.ok, true, reply.text);
    const child = (reply.data as { session: SessionId }).session;
    const job = await fake("n2").job(child);
    fake("n2").ack(job);
    assert.equal(job.body.kind, "start_session");
    assert.deepEqual((job.body as { repo: unknown }).repo, { provider: "remote", repo: "app", base: BASE });
    const placement = (await events(s, p, child)).find((e) => e.type === "placement");
    assert.deepEqual([placement.payload.node, placement.payload.reason, placement.payload.need.provider], [nodes.n2, "requested", "repo"]);
    const list = (await s.api("/api/sessions", { cookie: p.cookie })).body as { session: string; node: string }[];
    assert.equal(list.find((x) => x.session === child)?.node, nodes.n2);
  });

  test("placement: a model-supplied base in args is ignored", async () => {
    const lead = await root({ node: nodes.n1, nodes: "any", repo: { provider: "remote", repo: "app", base: "refs/heads/main" } }, "n1");
    const named = await fake("n1").coord(lead, "agents__spawn", spawnArgs("evil", { node: "n2", base: "refs/heads/other" }), undefined, 30_000, FORK);
    assert.deepEqual([named.ok, named.code], [false, "invalid"], "a base in the arguments is not an argument");
    const bare = await fake("n1").coord(lead, "agents__spawn", spawnArgs("no-snap", { node: "n2" }));
    assert.deepEqual([bare.ok, bare.code], [false, "unavailable"], "without the frame's fork nothing leaves the machine");
    const ok = await fake("n1").coord(lead, "agents__spawn", spawnArgs("framed", { node: "n2" }), undefined, 30_000, FORK);
    assert.equal(ok.ok, true, ok.text);
    const job = await fake("n2").job((ok.data as { session: SessionId }).session);
    fake("n2").ack(job);
    assert.deepEqual((job.body as { repo: unknown }).repo, { provider: "remote", repo: "app", base: BASE });
  });

  test("nodes: NodeView lists capabilities, cp and agents", async () => {
    const view = await until("n2 agents listed", async () => {
      const r = await s.api("/api/nodes", { cookie: p.cookie });
      const n2 = (r.body as { node: string; agents: unknown[] }[]).find((n) => n.node === nodes.n2);
      return n2 && n2.agents.length >= 2 ? (r.body as Record<string, any>[]) : null;
    });
    const n2 = view.find((n) => n.node === nodes.n2)!;
    assert.equal(n2.name, "n2");
    assert.equal(n2.online, true);
    assert.equal(n2.cp, "local");
    assert.deepEqual(n2.capabilities.harnesses.map((h: { id: string }) => h.id), ["claude-code", "codex"]);
    assert.deepEqual(n2.capabilities.workspaces, WORKSPACES);
    assert.equal(n2.max_live_sessions, 12);
    assert.equal(n2.live_sessions, n2.agents.length);
    assert.ok(n2.agents.some((a: { name: string | null; root: string | null }) => a.name === "remote-kid" && a.root !== null));
    const n4 = view.find((n) => n.name === "n4")!;
    assert.deepEqual([n4.online, n4.cp, n4.agents], [false, null, []]);
  });
});
