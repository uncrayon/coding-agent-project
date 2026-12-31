// Placement (docs/M4-PLAN.md §1.6): the pure rule table, then the same rules end to end on real
// workerd with three scripted nodes: creates with node null, spawns by name and `any`, the tree's
// machine allow-list, the shared-remote rule and the fork base that only the node's frame carries.
import type { ForkRef, HarnessId, NodeCapabilities, NodeId, SessionId, WorkspaceInfo } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { AGENT_CAPABILITIES, FakeNode, type Draft } from "../dev/fake-node.ts";
import { place, type Need, type NodeRow } from "../src/placement.ts";
import { ulid } from "../src/util.ts";
import { claimNode, events, paired, sleep, stack, until, writeSqlite, type Paired, type Stack } from "./lib.ts";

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
  let n2Token: string;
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
    // A node that reconnects after a control-plane restart goes on from its own sequence numbers.
    const before = fakes.findLast((x) => x.node === node);
    if (before) f["nodeSeq"] = before["nodeSeq"];
    await f.hello(name, c);
    fakes.push(f);
    return f;
  }

  const fake = (name: string) => fakes.findLast((f) => f.node === nodes[name])!;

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
    s = await stack({ ALETHIO_CP_ID: "local", ALETHIO_CP_INDEX: "1" });
    p = await paired(s);
    nodes.n1 = p.node as NodeId;
    const n2 = await enroll("n2");
    const n3 = await enroll("n3");
    nodes.n2 = n2.node;
    n2Token = n2.token;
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

  test("placement: a fork stays on the spawner's own repo, and the child's machine may then use git on it", async () => {
    const lead = await root({ node: nodes.n1, nodes: "any", repo: { provider: "remote", repo: "app", base: "refs/heads/main" } }, "n1");
    const elsewhere = { ...FORK, repo: "secrets" } as ForkRef;
    const refused = await fake("n1").coord(lead, "agents__spawn", spawnArgs("elsewhere", { node: "n2" }), undefined, 30_000, elsewhere);
    assert.deepEqual([refused.ok, refused.code], [false, "invalid"], refused.text);
    assert.match(refused.text, /your own repo/);
    const reply = await fake("n1").coord(lead, "agents__spawn", spawnArgs("elsewhere", { node: "n2" }), undefined, 30_000, FORK);
    assert.equal(reply.ok, true, `the refused spawn left no child behind: ${reply.text}`);
    const child = (reply.data as { session: SessionId }).session.slice("session:".length);
    const git = async (repo: string) => (await fetch(`${s.url}/git/${repo}/a/${child}/info/refs?service=git-receive-pack`, { headers: { authorization: `Bearer ${n2Token}` } })).status;
    assert.deepEqual([await git("app"), await git("secrets")], [200, 403]);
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

  // ---------- returning work (docs/REMOTE-MACHINES-PLAN.md §1.1) ----------

  const COMMIT = "89abcdef0123456789abcdef0123456789abcdef";
  const ulidOf = (x: string) => x.slice(x.indexOf(":") + 1);
  const status = (state: string, extra: object = {}): Draft => ({ type: "status", payload: { state, ...extra } });
  const answer = (text: string): Draft => ({ type: "result", payload: { turn: 1, text, stop_reason: "end_turn", checks: [] } });
  const failure = (message: string): Draft => ({ type: "error", payload: { where: "workspace", message, raw: null } });
  const checkpoint = (child: SessionId, pushed: boolean): Draft => {
    const branch = `alethio/${ulidOf(child)}`;
    return {
      type: "workspace",
      payload: {
        op: "checkpoint",
        node: nodes.n2,
        repo: { provider: "remote", repo: "app", base: BASE },
        branch,
        commit: COMMIT,
        parent: BASE,
        files_changed: 1,
        agent_commits: 0,
        trailers: { agent_session: child, causation_id: "cp/x", harness: "codex", model: "deepseek-flash" },
        ...(pushed ? { pushed: { repo: "app", ref: `refs/heads/${branch}`, commit: COMMIT } } : {}),
      },
    } as Draft;
  };

  const overspend = (nanousd: number) => ({
    type: "model_call",
    payload: {
      call_id: `mc_${ulid()}`,
      wire: "anthropic_messages",
      provider: "deepseek",
      requested_model: "deepseek-flash",
      upstream_model: "deepseek-flash",
      served_model: "deepseek-flash",
      stream: true,
      request_effort: null,
      request_tools: [],
      status: 200,
      outcome: "ok",
      partial: false,
      tokens: { input_total: 100, input_cache_hit: 0, input_cache_miss: 100, input_cache_write: 0, output: 10, reasoning: null },
      cost: { nanousd, price_id: "deepseek-flash", tier: "off_peak" },
      usage_raw: null,
      started_at: new Date().toISOString(),
      ttfb_ms: 1,
      duration_ms: 2,
      request_bytes: 1,
      response_bytes: 1,
      error: null,
    },
  }) satisfies Draft;

  const lead = () => root({ node: nodes.n1, nodes: "any", repo: { provider: "remote", repo: "app", base: "refs/heads/main" } }, "n1");

  /** A repo-backed child of `parent` on n2, started. */
  async function child(parent: SessionId, name: string, on = "n1", extra: Record<string, unknown> = {}) {
    const reply = await fake(on).coord(parent, "agents__spawn", spawnArgs(name, { node: "n2", ...extra }), undefined, 30_000, FORK);
    assert.equal(reply.ok, true, reply.text);
    const session = (reply.data as { session: SessionId }).session;
    const job = await fake("n2").job(session);
    fake("n2").ack(job);
    await fake("n2").emit(session, [status("starting"), status("running", { turn: 1 })]);
    return { session, reply, start: job.body as { kind: "start_session"; prompt: string } };
  }

  /** The child answers and idles; the close job shows SwarmDO has given its verdict. */
  async function accepted(session: SessionId, text = "KDONE") {
    await fake("n2").emit(session, [answer(text), status("idle", { turn: 1 })]);
    const close = await fake("n2").job(session);
    fake("n2").ack(close);
    assert.equal(close.body.kind, "close");
  }

  const wait = (parent: SessionId, name: string, timeout_ms = 20_000, on = "n1") => fake(on).coord(parent, "agents__wait", { agents: [name], timeout_ms });

  test("return: a remote child's result waits for its session to end, then names the branch, commit and command", async () => {
    const r = await lead();
    const kid = await child(r, "kid");
    const branch = `alethio/${ulidOf(kid.session)}`;
    assert.ok(kid.reply.text.includes(`on n2 as session ${kid.session}. Its work will be on branch ${branch}.`), kid.reply.text);
    assert.deepEqual([(kid.reply.data as { node: string }).node, (kid.reply.data as { branch: string }).branch], [nodes.n2, branch]);
    assert.ok(kid.start.prompt.includes(`Alethio commits it on branch ${branch}`), kid.start.prompt);
    await accepted(kid.session);
    const early = await wait(r, "kid", 300);
    assert.match(early.text, /still pending: kid/);
    const held = wait(r, "kid");
    await fake("n2").emit(kid.session, [checkpoint(kid.session, true), status("done", { stop_reason: "end_turn" })]);
    const w = await held;
    assert.ok(w.text.includes(`verdict accept_unchecked after 0 send-back(s)\nwork returned: branch ${branch}, commit ${COMMIT}. Commit your own uncommitted files first, then get it with: git fetch origin ${branch} && git merge ${COMMIT}\nresult:\nKDONE`), w.text);
    assert.deepEqual((w.data as { finished: { work: unknown }[] }).finished[0]!.work, { branch, commit: COMMIT, returned: true, note: null });
    await fake("n2").emit(kid.session, [failure("a late recovery report"), checkpoint(kid.session, false)]);
    await until("the late events are folded", async () => (await events(s, p, kid.session)).some((e) => e.type === "workspace" && !e.payload.pushed));
    await sleep(300);
    const after = await fake("n1").coord(r, "agents__status", { agents: ["kid"] });
    assert.ok(after.text.includes("work returned:") && !after.text.includes("late recovery"), after.text);
  });

  const outcomes: [string, (c: SessionId) => Draft[], RegExp, RegExp?][] = [
    ["a failed push", (c) => [failure("push of alethio/x failed: refused"), checkpoint(c, false), status("done")], /work not returned: push of alethio\/x failed: refused\. Commit 89abcdef0123456789abcdef0123456789abcdef is only on machine node:/],
    ["a commit nobody pushed", (c) => [checkpoint(c, false), status("done")], /work not returned: its machine did not push it\. Commit 89abcdef/],
    ["a note beside pushed work", (c) => [failure("branch feature also has commits that are not on alethio/x; they stayed on its machine"), checkpoint(c, true), status("done")], /work returned: [^\n]*\nnote: branch feature also has commits/],
    ["nothing reported", () => [status("done")], /no work returned: its machine reported no changes/, /work not returned/],
    ["a crashed session", () => [status("failed", { detail: "node restarted before checkpoint" })], /verdict failed[^\n]*\nwork not returned: node restarted before checkpoint/, /no work returned/],
    ["a failure without a detail", () => [status("failed")], /verdict failed[^\n]*\nwork not returned: the session failed/, /no work returned/],
  ];
  for (const [i, [what, ending, expected, never]] of outcomes.entries()) {
    test(`return: the reply of a held wait states ${what}`, async () => {
      const r = await lead();
      const kid = await child(r, `out${i}`);
      const held = wait(r, `out${i}`);
      await fake("n2").emit(kid.session, [answer("KDONE"), ...ending(kid.session)]);
      const w = await held;
      assert.match(w.text, expected);
      if (never) assert.doesNotMatch(w.text, never);
    });
  }

  test("return: an idle parent is woken only after the child ends, with the work line, and a later wait does not repeat it", async () => {
    const r = await lead();
    const kid = await child(r, "solo");
    await fake("n1").emit(r, [answer("waiting"), status("idle", { turn: 1 })]);
    await accepted(kid.session);
    await fake("n2").emit(kid.session, [checkpoint(kid.session, true), status("done")]);
    const wake = await fake("n1").job(r);
    fake("n1").ack(wake);
    assert.ok(wake.body.kind === "prompt" && wake.body.text.includes("work returned: branch alethio/"), JSON.stringify(wake.body));
    await sleep(300);
    const log = await events(s, p, r);
    assert.deepEqual([log.filter((e) => e.type === "prompt" && e.payload.origin?.kind === "wake").length, log.filter((e) => e.type === "close_request").length], [1, 0]);
    await fake("n1").emit(r, [status("running", { turn: 2 })]);
    await wait(r, "solo");
    const inbox = await fake("n1").coord(r, "agents__inbox", {});
    assert.equal(inbox.text, "no messages");
  });

  test("return: a cancelled remote child counts as finished at once, and its work line follows", async () => {
    const r = await lead();
    const kid = await child(r, "stopped");
    assert.equal((await fake("n1").coord(r, "agents__cancel", { agent: "stopped" })).ok, true);
    const now = await wait(r, "stopped");
    assert.match(now.text, /work not returned yet: the session is still closing/);
    const close = await fake("n2").job(kid.session);
    fake("n2").ack(close);
    await fake("n2").emit(kid.session, [checkpoint(kid.session, true), status("cancelled")]);
    await until("the final report", async () => (await events(s, p, r)).some((e) => e.type === "spawn"));
    const inbox = await until("the work line", async () => {
      const x = await fake("n1").coord(r, "agents__inbox", {});
      return x.text.includes("work returned: branch alethio/") ? x : null;
    });
    assert.ok(inbox);
  });

  test("return: a mid-level agent that did not wait reads its remote child's report before it is judged", async () => {
    const r = await lead();
    const mid = await child(r, "mid");
    const leaf = await child(mid.session, "leaf", "n2");
    await fake("n2").emit(mid.session, [answer("started leaf"), status("idle", { turn: 1 })]);
    await until("mid idle", async () => (await s.api(`/api/trees/${ulidOf(r)}`, { cookie: p.cookie })).body.agents.find((a: { name: string }) => a.name === "mid")?.state === "idle");
    await accepted(leaf.session, "LEAF");
    await fake("n2").emit(leaf.session, [checkpoint(leaf.session, true), status("done")]);
    const next = await fake("n2").job(mid.session);
    fake("n2").ack(next);
    assert.ok(next.body.kind === "prompt" && next.body.text.includes(`work returned: branch alethio/${ulidOf(leaf.session)}`), JSON.stringify(next.body));
  });

  test("return: one alarm that reports two silent children wakes their idle parent once, with both reports", async () => {
    const r = await lead();
    const qa = await child(r, "qa");
    const qb = await child(r, "qb");
    await fake("n1").emit(r, [answer("waiting"), status("idle", { turn: 1 })]);
    await accepted(qa.session);
    await accepted(qb.session);
    await age(["qa", "qb"], r, 121_000);
    const wake = await fake("n1").job(r);
    fake("n1").ack(wake);
    const text = wake.body.kind === "prompt" ? wake.body.text : "";
    assert.equal(text.match(/has not confirmed the end/g)?.length, 2, JSON.stringify(wake.body));
    await sleep(300);
    assert.equal((await events(s, p, r)).filter((e) => e.type === "prompt" && e.payload.origin?.kind === "wake").length, 1);
  });

  const wakes = async (session: SessionId) => (await events(s, p, session)).filter((e) => e.type === "prompt" && e.payload.origin?.kind === "wake").length;

  test("return: two remote children that return at different moments both reach their idle parent", async () => {
    const r = await lead();
    const early = await child(r, "early");
    const late = await child(r, "late");
    await fake("n1").emit(r, [answer("waiting"), status("idle", { turn: 1 })]);
    for (const kid of [early, late]) await accepted(kid.session);
    await fake("n2").emit(early.session, [checkpoint(early.session, true), status("done")]);
    const first = await fake("n1").job(r);
    fake("n1").ack(first);
    await fake("n2").emit(late.session, [checkpoint(late.session, true), status("done")]);
    await sleep(500);
    // The node is in turn 2 now: a prompt that reaches it is refused (supervisor.rs).
    if (fake("n1").frames.some((f) => f.t === "job" && f.session === r && f.seq > first.seq)) fake("n1").ack(await fake("n1").job(r), false);
    await fake("n1").emit(r, [status("running", { turn: 2 }), answer("read one"), status("idle", { turn: 2 })]);
    const next = await fake("n1").job(r);
    fake("n1").ack(next);
    assert.ok(next.body.kind === "prompt" && next.body.turn === 3 && next.body.text.includes(`work returned: branch alethio/${ulidOf(late.session)}`), JSON.stringify(next.body));
  });

  test("return: a wake that the parent's machine refuses is sent again after 120 s, as the turn the machine expects", async () => {
    const r = await lead();
    const kid = await child(r, "shy");
    await fake("n1").emit(r, [answer("waiting"), status("idle", { turn: 1 })]);
    await accepted(kid.session);
    await fake("n2").emit(kid.session, [checkpoint(kid.session, true), status("done")]);
    const refused = await fake("n1").job(r);
    fake("n1").ack(refused, false);
    await until("the refusal is logged", async () => (await events(s, p, r)).some((e) => e.type === "error" && e.payload.where === "node.job"));
    await age(["root"], r, 121_000, "prompted_at");
    const again = await fake("n1").job(r);
    fake("n1").ack(again);
    assert.ok(again.body.kind === "prompt" && again.body.turn === 2 && again.body.text.includes(`work returned: branch alethio/${ulidOf(kid.session)}`), JSON.stringify(again.body));
  });

  test("return: only the refusal of a job this machine was just sent is recorded", async () => {
    const r = await lead();
    const kid = await child(r, "guarded");
    await fake("n1").emit(r, [answer("waiting"), status("idle", { turn: 1 })]);
    await accepted(kid.session);
    await fake("n2").emit(kid.session, [checkpoint(kid.session, true), status("done")]);
    const wake = await fake("n1").job(r);
    fake("n2").ack(wake, false);
    await sleep(500);
    fake("n1").ack(wake);
    fake("n1").ack(wake, false);
    await sleep(500);
    assert.deepEqual((await events(s, p, r)).filter((e) => e.type === "error"), []);
  });

  test("return: a refusal the session cannot store yet does not hold up the machine's later jobs, and is stored later", async () => {
    const r = await lead();
    const mid = await child(r, "jammed");
    const leaf = await child(mid.session, "under", "n2");
    await fake("n2").emit(mid.session, [answer("waiting"), status("idle", { turn: 1 })]);
    await until("jammed idle", async () => (await s.api(`/api/trees/${ulidOf(r)}`, { cookie: p.cookie })).body.agents.find((a: { name: string }) => a.name === "jammed")?.state === "idle");
    await accepted(leaf.session, "LEAF");
    await fake("n2").emit(leaf.session, [checkpoint(leaf.session, true), status("done")]);
    await fake("n2").job(mid.session);
    // The session's storage fails the write of a refusal until `until`.
    const failing = Math.floor(Date.now() / 1000) + 15;
    await s.wd.kill();
    writeSqlite(s.data, "SessionDO", [`CREATE TRIGGER jam BEFORE INSERT ON events WHEN NEW.type = 'error' AND CAST(strftime('%s', 'now') AS INTEGER) < ${failing} BEGIN SELECT RAISE(ABORT, 'injected'); END`], `SELECT 1 FROM events WHERE eid LIKE '%${ulidOf(mid.session)}/%' AND type = 'prompt'`);
    await s.restart();
    await connect(nodes.n1!, p.token, "laptop", caps(["claude-code", "dsh"]));
    await connect(nodes.n2!, n2Token, "n2", caps(["claude-code", "codex"]));
    fake("n2").ack(await fake("n2").job(mid.session), false);
    assert.equal((await fake("n1").coord(r, "agents__cancel", { agent: "jammed" })).ok, true);
    assert.equal((await fake("n2").job(mid.session)).body.kind, "close");
    const logged = async () => (await events(s, p, mid.session)).some((e) => e.type === "error" && e.payload.where === "node.job");
    assert.equal(await logged(), false, "the write was still failing");
    await until("the refusal is stored", logged, 40_000);
  });

  test("return: a wake its parent's offline machine has not started is not sent twice", async () => {
    const r = await lead();
    const kid = await child(r, "patient");
    await fake("n1").emit(r, [answer("waiting"), status("idle", { turn: 1 })]);
    fake("n1").close();
    await accepted(kid.session);
    await fake("n2").emit(kid.session, [checkpoint(kid.session, true), status("done")]);
    await until("the wake is stored", async () => (await wakes(r)) === 1);
    await age(["root"], r, 121_000, "prompted_at");
    const job = await fake("n1").job(r);
    fake("n1").ack(job);
    assert.equal(job.body.kind, "prompt");
    await sleep(6_000);
    assert.equal(await wakes(r), 1, "the alarm saw the log still waiting for this turn");
  });

  for (const [i, how] of ["ends", "falls silent"].entries()) test(`return: a root that waits for a grandchild whose parent failed is engaged when the grandchild ${how}`, async () => {
    const r = await lead();
    const mid = await child(r, `gone${i}`);
    const leaf = await child(mid.session, `orphan${i}`, "n2");
    await accepted(leaf.session, "LEAF");
    await fake("n1").emit(r, [answer("waiting"), status("idle", { turn: 1 })]);
    await fake("n2").emit(mid.session, [status("failed", { detail: "boom" })]);
    const wake = await fake("n1").job(r);
    fake("n1").ack(wake);
    await fake("n1").emit(r, [status("running", { turn: 2 }), answer("noted"), status("idle", { turn: 2 })]);
    await sleep(300);
    assert.equal((await events(s, p, r)).filter((e) => e.type === "close_request").length, 0, "the grandchild is still closing");
    if (how === "ends") await fake("n2").emit(leaf.session, [checkpoint(leaf.session, true), status("done")]);
    else await age([`orphan${i}`], r, 121_000);
    const close = await fake("n1").job(r);
    fake("n1").ack(close);
    assert.deepEqual(close.body, { kind: "close", reason: "done" });
  });

  test("return: cancelling an accepted remote child that is still closing finishes it at once", async () => {
    const r = await lead();
    const kid = await child(r, "hung");
    await accepted(kid.session);
    assert.equal((await fake("n1").coord(r, "agents__cancel", { agent: "hung" })).ok, true);
    const now = await wait(r, "hung", 1_500);
    assert.match(now.text, /work not returned yet: the session is still closing/);
    await fake("n2").emit(kid.session, [checkpoint(kid.session, true), status("done")]);
    const inbox = await until("the work line", async () => {
      const x = await fake("n1").coord(r, "agents__inbox", {});
      return x.text.includes("work returned: branch alethio/") ? x : null;
    });
    assert.ok(inbox);
    assert.equal((await events(s, p, kid.session)).filter((e) => e.type === "close_request").length, 1);
  });

  test("return: an agent out of turns is judged, not killed, while its accepted remote child is still closing", async () => {
    const r = await root({ node: nodes.n1, nodes: "any", repo: { provider: "remote", repo: "app", base: "refs/heads/main" }, limits: { ...LIMITS, max_turns: 1 } }, "n1");
    const mid = await child(r, "last");
    const leaf = await child(mid.session, "tail", "n2");
    await accepted(leaf.session, "LEAF");
    await fake("n2").emit(mid.session, [answer("finished"), status("idle", { turn: 1 })]);
    await until("last idle", async () => (await s.api(`/api/trees/${ulidOf(r)}`, { cookie: p.cookie })).body.agents.find((a: { name: string }) => a.name === "last")?.state === "idle");
    await sleep(300);
    assert.equal((await events(s, p, mid.session)).filter((e) => e.type === "close_request").length, 0, "it waits for the child");
    await fake("n2").emit(leaf.session, [checkpoint(leaf.session, true), status("done")]);
    const close = await fake("n2").job(mid.session);
    fake("n2").ack(close);
    assert.deepEqual(close.body, { kind: "close", reason: "accepted" });
  });

  /** Ages one of an agent's clocks, as a long quiet stretch would, across a restart of the control plane. */
  async function age(names: string[], root: SessionId, ms: number, clock = "last_progress_at"): Promise<void> {
    await s.wd.kill();
    writeSqlite(s.data, "SwarmDO", [`UPDATE agents SET ${clock} = ${clock} - ${ms} WHERE name IN (${names.map((n) => `'${n}'`).join(", ")})`], `SELECT 1 FROM agents WHERE session = '${root}'`);
    await s.restart();
    await connect(nodes.n1!, p.token, "laptop", caps(["claude-code", "dsh"]));
    await connect(nodes.n2!, n2Token, "n2", caps(["claude-code", "codex"]));
  }

  test("return: a silent machine is reported after 120 s, and its late work is reported again", async () => {
    const r = await lead();
    const kid = await child(r, "quiet");
    await accepted(kid.session);
    await age(["quiet"], r, 121_000);
    const w = await wait(r, "quiet");
    assert.match(w.text, /work not returned: its machine has not confirmed the end of the session\. Check again with agents__status/);
    await fake("n2").emit(kid.session, [checkpoint(kid.session, true), status("done")]);
    const inbox = await until("the second report", async () => {
      const x = await fake("n1").coord(r, "agents__inbox", {});
      return x.text.includes("work returned: branch alethio/") ? x : null;
    });
    assert.ok(inbox);
  });

  test("return: the 120 s are counted from the close, not from the child's last event", async () => {
    const r = await lead();
    const mid = await child(r, "slow");
    const reply = await fake("n2").coord(mid.session, "agents__spawn", spawnArgs("helper", { workspace: "share" }));
    assert.equal(reply.ok, true, reply.text);
    const helper = (reply.data as { session: SessionId }).session;
    const job = await fake("n2").job(helper);
    fake("n2").ack(job);
    await fake("n2").emit(helper, [status("starting"), status("running", { turn: 1 })]);
    await fake("n2").emit(mid.session, [answer("done"), status("idle", { turn: 1 })]);
    await until("slow idle", async () => (await s.api(`/api/trees/${ulidOf(r)}`, { cookie: p.cookie })).body.agents.find((a: { name: string }) => a.name === "slow")?.state === "idle");
    await age(["slow"], r, 600_000);
    // The helper's end is what concludes `slow`: none of its own events arrive.
    await fake("n2").emit(helper, [answer("done"), status("idle", { turn: 1 })]);
    const next = await fake("n2").job(mid.session);
    fake("n2").ack(next);
    const w = await wait(r, "slow", 8_000);
    assert.match(w.text, /still pending: slow/);
  });

  test("return: an upgrade does not invent what became of an already judged child's work", async () => {
    const r = await lead();
    const gone = await child(r, "old");
    await accepted(gone.session);
    await fake("n2").emit(gone.session, [checkpoint(gone.session, true), status("done")]);
    await wait(r, "old");
    const closing = await child(r, "closing");
    await accepted(closing.session);
    await s.wd.kill();
    const version = s.sql("SwarmDO" as never, "SELECT value FROM meta WHERE key = 'schema_version'")[0] as { value: string };
    writeSqlite(s.data, "SwarmDO", ["work", "returned", "prompted", "prompted_at", "prompt"].map((c) => `ALTER TABLE agents DROP COLUMN ${c}`).concat(`UPDATE meta SET value = '${Number(version.value) - 2}' WHERE key = 'schema_version'`), `SELECT 1 FROM agents WHERE session = '${r}'`);
    await s.restart();
    await connect(nodes.n1!, p.token, "laptop", caps(["claude-code", "dsh"]));
    await connect(nodes.n2!, n2Token, "n2", caps(["claude-code", "codex"]));
    const w = await wait(r, "old", 2_000);
    assert.ok(w.text.includes(`verdict accept_unchecked after 0 send-back(s)\nwork: not recorded before the upgrade; check branch alethio/${ulidOf(gone.session)}\nresult:\nKDONE`), w.text);
    assert.equal((w.data as { finished: { work: unknown }[] }).finished[0]!.work, null);
    // The one still closing is heard out: its push arrives after the upgrade.
    const held = wait(r, "closing");
    await fake("n2").emit(closing.session, [checkpoint(closing.session, true), status("done")]);
    const late = await held;
    assert.ok(late.text.includes(`work returned: branch alethio/${ulidOf(closing.session)}, commit ${COMMIT}.`), late.text);
  });

  test("return: a child that ends over its cap is reported before its idle parent can close", async () => {
    const r = await lead();
    const kid = await child(r, "over", "n1", { budget: { nanousd: 1_000_000 } });
    await fake("n1").emit(r, [answer("waiting"), status("idle", { turn: 1 })]);
    await accepted(kid.session);
    await fake("n2").emit(kid.session, [overspend(2_000_000), checkpoint(kid.session, true), status("done")]);
    const next = await fake("n1").job(r);
    fake("n1").ack(next);
    assert.ok(next.body.kind === "prompt" && next.body.text.includes("work returned: branch alethio/"), JSON.stringify(next.body));
  });

});
