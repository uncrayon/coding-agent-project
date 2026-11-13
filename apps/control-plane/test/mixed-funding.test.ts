import type { CpToNode, ForkRef, ModelCall, NodeCapabilities, NodeId, SessionId, TreeLimits } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeNode, LOGIN_CAPABILITIES, type Draft } from "../dev/fake-node.ts";
import { ulid } from "../src/util.ts";
import { claimNode, events, paired, sleep, stack, until, type Paired, type Stack } from "./lib.ts";

const LOGIN = { kind: "login", provider: "openai" } as const;
const LIMITS: TreeLimits = { budget: { tokens: null, nanousd: 1_000_000_000, wall_ms: 3_600_000 }, max_depth: 4, max_fanout: 8, max_agents: 16, max_pair_rounds: 20, max_turns: 8, send_back_rounds: 1, stuck_after_ms: 300_000, coordination_budget_pct: 10 };
const CAPS: NodeCapabilities = { ...LOGIN_CAPABILITIES, features: [...(LOGIN_CAPABILITIES.features ?? []), "mixed_funding_v1", "leases"], workspaces: [{ provider: "git-worktree", ready: true, detail: null }, { provider: "repo", ready: true, detail: null }] };
const brief = { goal: "read-only project status", acceptance: [{ id: "status", text: "report status" }], report: "one paragraph" };
const call = (nanousd: number, outcome: ModelCall["outcome"] = "ok"): Draft => ({ type: "model_call", payload: { call_id: `mc_${ulid()}`, wire: "anthropic_messages", provider: "deepseek", requested_model: "deepseek-flash", upstream_model: "deepseek-flash", served_model: "deepseek-flash", stream: true, request_effort: null, request_tools: [], status: outcome === "ok" ? 200 : 402, outcome, partial: false, tokens: null, cost: { nanousd, price_id: "deepseek-flash", tier: "off_peak" }, usage_raw: null, started_at: new Date().toISOString(), ttfb_ms: 1, duration_ms: 2, request_bytes: 1, response_bytes: 1, error: outcome === "ok" ? null : "budget" } });

describe("explicit API helpers under a subscription", () => {
  let s: Stack;
  let p: Paired;
  let fake: FakeNode;
  before(async () => { s = await stack(); p = await paired(s); fake = await FakeNode.connect(s.url, p.token, p.node as NodeId); await fake.hello("mixed", CAPS); });
  after(async () => { fake.close(); await s.stop(); });
  const tree = (root: SessionId) => s.api(`/api/trees/${root.slice("session:".length)}`, { cookie: p.cookie });
  async function create(extra: object = {}) {
    return s.api("/api/sessions", { cookie: p.cookie, body: { client_request_id: `mixed-${ulid()}`, prompt: "Inspect this project with a helper", node: p.node, harness: "codex", model: "gpt-5-codex", repo: { provider: "node_local", node: p.node, name: "scratch" }, effort: "low", limits: LIMITS, source: LOGIN, conversation: true, approval_floor: "none", ...extra } });
  }
  async function root(extra: object = {}) {
    const created = await create(extra); assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.session as SessionId; const job = await fake.job(id); assert.equal(job.body.kind, "start_session"); fake.ack(job);
    await fake.emit(id, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
    return { id, job };
  }
  const api = (parent: SessionId, name: string, extra: object = {}) => fake.coord(parent, "agents__spawn", { name, harness: "claude-code", model: "deepseek-flash", funding: "api", budget: { nanousd: 750_000_000 }, workspace: "fork", brief, ...extra });
  async function start(id: SessionId) {
    const job = await fake.job(id); assert.ok(job.body.kind === "start_session"); fake.ack(job);
    await fake.emit(id, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
    return job;
  }
  async function capabilities(c: NodeCapabilities) {
    fake.capabilities(c);
    await until("updated capabilities", async () => {
      const got = (await s.api("/api/nodes", { cookie: p.cookie })).body.find((n: { node: string }) => n.node === p.node).capabilities as NodeCapabilities;
      return JSON.stringify(got.features) === JSON.stringify(c.features) && JSON.stringify(got.gateway.models) === JSON.stringify(c.gateway.models);
    });
  }

  test("legacy dollar defaults never authorize paid helpers", async () => {
    const { id, job } = await root(); assert.ok(job.body.kind === "start_session");
    assert.deepEqual(job.body.source, LOGIN); assert.equal(job.body.agent?.limits.nanousd, null);
    assert.equal((await tree(id)).body.limits.budget.nanousd, null);
    const refused = await api(id, "unauthorized"); assert.equal(refused.ok, false); assert.match(refused.text, /explicit API helper allowance/);
    const cat = await fake.coord(id, "agents__catalog", {}); assert.equal(cat.ok, true); assert.equal((cat.data as { api_helpers: { kind: string } }).api_helpers.kind, "disabled");
  });

  test("authorization requires a positive finite allowance and helper amount within it", async () => {
    for (const [limits, helper] of [[{ ...LIMITS, budget: { ...LIMITS.budget, nanousd: null } }, 100], [LIMITS, 0], [LIMITS, 1_000_000_001]] as const) {
      const got = await create({ limits, api_helpers: { kind: "enabled", max_helper_nanousd: helper } }); assert.equal(got.status, 400, JSON.stringify(got.body));
    }
    const apiRoot = await create({ source: { kind: "gateway" }, api_helpers: { kind: "enabled", max_helper_nanousd: 100 } }); assert.equal(apiRoot.status, 400);
  });

  test("catalog names runnable combinations and an explicitly paid child keeps the parent subscription", async () => {
    const { id, job } = await root({ api_helpers: { kind: "enabled", max_helper_nanousd: 750_000_000 } }); assert.ok(job.body.kind === "start_session");
    assert.deepEqual(job.body.source, LOGIN); assert.equal(job.body.agent?.limits.nanousd, null);
    const cat = await fake.coord(id, "agents__catalog", {}); assert.equal(cat.ok, true);
    const catalog = cat.data as { targets: { harness: string; model: string; funding: string; workspace_modes: string[]; available: boolean }[]; api_helpers: { allowance_nanousd: number; max_helper_nanousd: number } };
    assert.ok(catalog.targets.some((t) => t.harness === "claude-code" && t.model === "deepseek-flash" && t.funding === "api" && t.available));
    assert.equal(catalog.api_helpers.allowance_nanousd, 1_000_000_000); assert.equal(catalog.api_helpers.max_helper_nanousd, 750_000_000);
    assert.ok(catalog.targets.length > 0); for (const target of catalog.targets) assert.deepEqual(target.workspace_modes, ["fork"]);
    const sharedApi = await api(id, "shared-api", { workspace: "share" }); assert.equal(sharedApi.ok, false); assert.equal(sharedApi.code, "not_allowed"); assert.match(sharedApi.text, /Use workspace fork/);
    const sharedPlan = await api(id, "shared-plan", { workspace: "share", harness: "codex", model: "gpt-5-codex", funding: "openai_subscription", budget: null }); assert.equal(sharedPlan.ok, false); assert.equal(sharedPlan.code, "not_allowed"); assert.match(sharedPlan.text, /separate working copy/);
    assert.equal(fake.frames.filter((f) => f.t === "job" && f.body.kind === "start_session" && f.body.agent?.root === id && f.body.agent?.parent !== null).length, 0, "refused shared helpers must never receive a start job");

    const inherited = await api(id, "no-fallback", { funding: "inherit" }); assert.equal(inherited.ok, false); assert.match(inherited.text, /API-key fallback is disabled/);
    const missing = await api(id, "missing-cap", { budget: null }); assert.equal(missing.ok, false); assert.match(missing.text, /explicit positive budget.nanousd/);
    const excessive = await api(id, "too-much", { budget: { nanousd: 1_000_000_000 } }); assert.equal(excessive.ok, false); assert.equal(excessive.code, "limit");
    const wrongHarness = await api(id, "wrong-harness", { harness: "claude" }); assert.equal(wrongHarness.ok, false);
    const wrongModel = await api(id, "wrong-model", { model: "deepseek-v4-flash-latest" }); assert.equal(wrongModel.ok, false);
    const spawned = await api(id, "deepseek-review"); assert.equal(spawned.ok, true, spawned.text);
    const child = (spawned.data as { session: SessionId }).session; const childJob = await start(child); assert.ok(childJob.body.kind === "start_session");
    assert.deepEqual(childJob.body.source, { kind: "gateway" }); assert.equal(childJob.body.agent?.required_api_lease, true); assert.equal(childJob.body.agent?.limits.nanousd, 750_000_000);
    const nested = await api(child, "nested-api", { funding: "inherit" }); assert.equal(nested.ok, false); assert.match(nested.text, /cannot delegate further paid helpers/);
    const plan = await api(child, "plan-child", { harness: "codex", model: "gpt-5-codex", funding: "openai_subscription", budget: null }); assert.equal(plan.ok, true, plan.text);
    const planId = (plan.data as { session: SessionId }).session; const planJob = await start(planId); assert.ok(planJob.body.kind === "start_session"); assert.deepEqual(planJob.body.source, LOGIN); assert.equal(planJob.body.agent?.limits.nanousd, null);
    const bypass = await api(planId, "paid-grandchild"); assert.equal(bypass.ok, false); assert.match(bypass.text, /cannot delegate/);
  });

  test("the current half-dollar cap is refused before creating a helper, with exact provider and reservation evidence", async () => {
    const { id } = await root({ limits: { ...LIMITS, budget: { ...LIMITS.budget, nanousd: 2_000_000_000 } }, api_helpers: { kind: "enabled", max_helper_nanousd: 500_000_000 } });
    const realBounds = { ...CAPS, gateway: { models: CAPS.gateway.models.map((m) => m.id === "deepseek-flash" ? { ...m, required_request_reserve_nanousd: 786_432_000 } : m) } };
    await capabilities(realBounds);
    try {
      const catalog = await fake.coord(id, "agents__catalog", {});
      assert.equal(catalog.ok, true);
      const targets = (catalog.data as { targets: { model: string; harness: string; provider: string; display_name: string; available: boolean; reason: string; required_request_reserve_nanousd: number }[] }).targets;
      const direct = targets.find((t) => t.model === "deepseek-flash" && t.harness === "claude-code");
      assert.deepEqual({ provider: direct?.provider, display_name: direct?.display_name, available: direct?.available, reason: direct?.reason, reserve: direct?.required_request_reserve_nanousd }, { provider: "deepseek", display_name: "DeepSeek-V4.1-Flash", available: false, reason: "helper_budget_below_reservation", reserve: 786_432_000 });
      assert.ok(targets.some((t) => t.model.startsWith("openrouter/") && t.provider === "openrouter" && t.reason === "provider_key_missing"));
      const refused = await api(id, "unrunnable", { budget: { nanousd: 500_000_000 } });
      assert.equal(refused.ok, false); assert.equal(refused.code, "limit");
      assert.deepEqual(refused.data, { reason: "helper_budget_below_reservation", provider: "deepseek", model: "deepseek-flash", required_request_reserve_nanousd: 786_432_000, requested_budget_nanousd: 500_000_000, max_helper_nanousd: 500_000_000, remaining_allowance_nanousd: 2_000_000_000 });
      assert.match(refused.text, /No helper was created/);
      assert.equal((await tree(id)).body.agents.length, 1);
      assert.equal(fake.frames.some((f) => f.t === "job" && f.body.kind === "start_session" && f.body.agent?.root === id && f.body.agent?.parent !== null), false);
      const { id: authorized } = await root({ api_helpers: { kind: "enabled", max_helper_nanousd: 1_000_000_000 } });
      const started = await api(authorized, "sufficient", { budget: { nanousd: 786_432_000 } });
      assert.equal(started.ok, true, started.text);
    } finally { await capabilities(CAPS); }
  });

  test("placement rechecks key, pricing, model and enforcement support on the chosen node", async () => {
    const { id } = await root({ api_helpers: { kind: "enabled", max_helper_nanousd: 750_000_000 } });
    const disabled = [
      { ...CAPS, features: (CAPS.features ?? []).filter((f) => f !== "mixed_funding_v1") },
      { ...CAPS, gateway: { models: CAPS.gateway.models.map((m) => ({ ...m, available: false })) } },
      { ...CAPS, gateway: { models: CAPS.gateway.models.map((m) => ({ ...m, price: null })) } },
      { ...CAPS, gateway: { models: CAPS.gateway.models.map(({ required_request_reserve_nanousd: _, ...m }) => m) } },
    ];
    try { for (const c of disabled) { await capabilities(c); const r = await api(id, "unavailable"); assert.equal(r.ok, false, r.text); } }
    finally { await capabilities(CAPS); }
    const children = fake.frames.filter((f) => f.t === "job" && f.body.kind === "start_session" && f.body.agent?.root === id && f.body.agent?.parent !== null); assert.equal(children.length, 0);
  });

  test("API allowance exhaustion stops paid children while subscription reporting remains usable", async () => {
    const { id } = await root({ api_helpers: { kind: "enabled", max_helper_nanousd: 750_000_000 } });
    const a = await api(id, "review-a"); const b = await api(id, "review-b"); assert.equal(a.ok && b.ok, true);
    const aid = (a.data as { session: SessionId }).session, bid = (b.data as { session: SessionId }).session; await start(aid); await start(bid);
    await fake.emit(aid, [call(600_000_000)]); await fake.emit(bid, [call(400_000_000)]);
    await until("aggregate API charges", async () => (await tree(id)).body.spent.nanousd === 1_000_000_000);
    const rootEvents = await events(s, p, id); assert.equal(rootEvents.some((e) => e.type === "close_request"), false, "subscription root must remain alive");
    const blocked = await api(id, "over-allowance"); assert.equal(blocked.ok, false); assert.equal(blocked.code, "limit");
    const board = await fake.coord(id, "board__add", { task: "report", title: "API allowance exhausted; report with subscription" }); assert.equal(board.ok, true, board.text);
    const cat = await fake.coord(id, "agents__catalog", {}); assert.equal(cat.ok, true); assert.equal((cat.data as { api_helpers: { remaining_nanousd: number } }).api_helpers.remaining_nanousd, 0);
    for (const child of [aid, bid]) { const close = await fake.job(child); assert.ok(close.body.kind === "close"); fake.ack(close); await fake.emit(child, [{ type: "status", payload: { state: "cancelled" } }]); }
    await until("both stopped helper reports", async () => (await tree(id)).body.agents.filter((a: { result: unknown; session: string }) => a.session !== id && a.result !== null).length === 2);
    const results = await fake.coord(id, "agents__inbox", {}); assert.equal(results.ok, true);
    await fake.emit(id, [{ type: "result", payload: { turn: 1, text: "Paid helpers stopped at their allowance", stop_reason: "end_turn", checks: [] } }, { type: "status", payload: { state: "idle", turn: 1 } }]);
    await until("subscription parent idle after helper allowance", async () => (await tree(id)).body.agents[0].state === "idle");
    const followup = await s.api(`/api/sessions/${id.slice("session:".length)}/messages`, { cookie: p.cookie, body: { client_request_id: `followup-${ulid()}`, text: "Continue using my subscription" } }); assert.equal(followup.status, 200, JSON.stringify(followup.body));
    const next = await fake.job(id); assert.equal(next.body.kind, "prompt"); fake.ack(next);

  });
  test("queued paid helpers retain their enforcement setup across reconnects and cannot move to older nodes", async () => {
    const remote = { provider: "remote", repo: "app", base: "refs/heads/main" };
    const { id } = await root({ repo: remote, nodes: "any", on_offline: "move", move_after_ms: 10_000, api_helpers: { kind: "enabled", max_helper_nanousd: 750_000_000 } });
    const code = await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } }); const enrolled = await claimNode(s, code.body.code, "paid-worker"); assert.equal(enrolled.res.status, 200);
    const workerId = enrolled.node as NodeId;
    let worker = await FakeNode.connect(s.url, enrolled.token, workerId); await worker.hello("paid-worker", CAPS); worker.close(); await worker.closed;
    const online = async () => (await s.api("/api/nodes", { cookie: p.cookie })).body.find((n: { node: string }) => n.node === workerId).online;
    await until("worker offline", async () => !(await online()));
    const snapshot = { repo: "app", base: "0123456789abcdef0123456789abcdef01234567" } as ForkRef;
    const spawned = await fake.coord(id, "agents__spawn", { name: "queued-paid", harness: "claude-code", model: "deepseek-flash", funding: "api", budget: { nanousd: 750_000_000 }, workspace: "fork", node: workerId, brief }, undefined, 30_000, snapshot); assert.equal(spawned.ok, true, spawned.text);
    const child = (spawned.data as { session: SessionId }).session;
    const noFeature = { ...CAPS, features: (CAPS.features ?? []).filter((f) => f !== "mixed_funding_v1") };
    try {
      await capabilities(noFeature);
      for (const missing of ["agents", "leases", "mixed_funding_v1"]) {
        worker = await FakeNode.connect(s.url, enrolled.token, workerId); await worker.hello("paid-worker", { ...CAPS, features: (CAPS.features ?? []).filter((f) => f !== missing) });
        const leaked = await worker.next((f) => f.t === "job" && f.session === child, 300).catch(() => null); assert.equal(leaked, null, `missing ${missing} must not strip the required paid-helper setup`);
        worker.close(); await worker.closed; await until("downgraded worker offline", async () => !(await online()));
      }
      await sleep(11_000);
      const view = (await s.api("/api/sessions", { cookie: p.cookie })).body.find((r: { session: string }) => r.session === child); assert.equal(view.node, workerId, "an unstarted helper cannot move to a node lacking mixed funding enforcement");
      await capabilities(CAPS);
      worker = await FakeNode.connect(s.url, enrolled.token, workerId); await worker.hello("paid-worker", CAPS);
      const delivered = await worker.job(child); assert.ok(delivered.body.kind === "start_session"); assert.equal(delivered.body.agent?.required_api_lease, true); assert.equal(delivered.body.agent?.limits.nanousd, 750_000_000); worker.ack(delivered);
      worker.close(); await worker.closed; await until("started worker offline", async () => !(await online()));
      await sleep(11_000);
      const sent = (await s.api("/api/sessions", { cookie: p.cookie })).body.find((r: { session: string }) => r.session === child); assert.equal(sent.node, workerId, "a helper whose start job went out must never move and reset its fence");
      assert.equal(fake.frames.some((f) => f.t === "job" && f.session === child), false);
    } finally { worker.close(); await capabilities(CAPS); }
  });

  test("a first-request helper dollar refusal closes only that helper with the stable gateway code", async () => {
    const { id } = await root({ api_helpers: { kind: "enabled", max_helper_nanousd: 750_000_000 } });
    const spawned = await api(id, "small-helper", { budget: { nanousd: 250_000_000 } }); assert.equal(spawned.ok, true); const child = (spawned.data as { session: SessionId }).session; await start(child);
    const refused = call(0, "rejected_budget"); refused.payload = { ...(refused.payload as ModelCall), tokens: null, cost: null, error: "session_budget_reached_nanousd" };
    await fake.emit(child, [refused]);
    const close = await fake.job(child); assert.ok(close.body.kind === "close"); assert.equal(close.body.reason, "limit"); fake.ack(close);
    assert.equal((await events(s, p, id)).some((e) => e.type === "close_request"), false);
    assert.equal((await tree(id)).body.spent.nanousd, 0);
    const late = call(0, "rejected_budget"); late.payload = { ...(late.payload as ModelCall), cost: null, tokens: null, error: "tree_budget_reached" };
    await fake.emit(child, [late]);
    await fake.emit(child, [{ type: "result", payload: { turn: 1, text: "", stop_reason: "cancelled", checks: [] } }, { type: "status", payload: { state: "cancelled", stop_reason: "cancelled" } }]);
    await until("failure result delivered", async () => (await events(s, p, id)).some((e) => e.type === "agent_message"));
    const expected = { reason: "session_budget_reached_nanousd", scope: "session", limit: "nanousd", spent: 0, cap: 250_000_000 };
    const inbox = await fake.coord(id, "agents__inbox", { since: "msg_00000000000000000000000000" });
    assert.equal(inbox.ok, true); assert.match(inbox.text, /session_budget_reached_nanousd/);
    assert.deepEqual((inbox.data as { messages: { data: { budget_refusal: unknown } }[] }).messages[0]?.data?.budget_refusal, expected);
    const waited = await fake.coord(id, "agents__wait", { agents: ["small-helper"], timeout_ms: 0 });
    assert.equal(waited.ok, true); assert.match(waited.text, /session budget.*could not cover/);
    assert.deepEqual((waited.data as { finished: { budget_refusal: unknown }[] }).finished[0]?.budget_refusal, expected);
    const report = await fake.coord(id, "board__add", { task: "small-refusal", title: "Helper cap cannot fit its first request" }); assert.equal(report.ok, true, report.text);
  });

  test("a fresh helper session cap refusal after earlier API spend stops only that helper", async () => {
    const { id } = await root({ api_helpers: { kind: "enabled", max_helper_nanousd: 750_000_000 } });
    const prior = await api(id, "prior-spend"); assert.equal(prior.ok, true); const priorId = (prior.data as { session: SessionId }).session; await start(priorId);
    await fake.emit(priorId, [call(9_143_640)]);
    await until("earlier API spend", async () => (await tree(id)).body.spent.nanousd === 9_143_640);
    const small = await api(id, "fresh-small", { budget: { nanousd: 250_000_000 } }); assert.equal(small.ok, true); const child = (small.data as { session: SessionId }).session; await start(child);
    const sibling = await api(id, "live-sibling", { budget: { nanousd: 250_000_000 } }); assert.equal(sibling.ok, true); const siblingId = (sibling.data as { session: SessionId }).session; await start(siblingId);
    const refused = call(0, "rejected_budget"); refused.payload = { ...(refused.payload as ModelCall), cost: null, tokens: null, error: "session_budget_reached_nanousd" };
    await fake.emit(child, [refused]);
    const close = await fake.job(child); assert.ok(close.body.kind === "close"); fake.ack(close);
    const limit = (await events(s, p, id)).find((e) => e.type === "swarm" && e.payload.kind === "limit");
    assert.ok(limit && limit.type === "swarm" && limit.payload.kind === "limit");
    assert.deepEqual([limit.payload.scope, limit.payload.cap, limit.payload.spent], [child, 250_000_000, 0]);
    const rootEvents = await events(s, p, id); assert.equal(rootEvents.some((e) => e.type === "close_request"), false);
    for (const kept of [priorId, siblingId]) assert.equal((await events(s, p, kept)).some((e) => e.type === "close_request"), false, "another helper must remain running");
    assert.equal((await fake.coord(id, "board__add", { task: "small-cap-report", title: "The child cap refused a request; the task allowance remains available" })).ok, true);
    assert.equal((await tree(id)).body.spent.nanousd, 9_143_640);
  });

  test("a tree grant refusal stops only the blocked API helper without claiming the root allowance was spent", async () => {
    const { id } = await root({ api_helpers: { kind: "enabled", max_helper_nanousd: 750_000_000 } });
    const first = await api(id, "tree-prior"); assert.equal(first.ok, true); const firstId = (first.data as { session: SessionId }).session; await start(firstId); await fake.emit(firstId, [call(9_143_640)]);
    await until("prior tree spend", async () => (await tree(id)).body.spent.nanousd === 9_143_640);
    const second = await api(id, "tree-blocked"); assert.equal(second.ok, true); const child = (second.data as { session: SessionId }).session; await start(child);
    const refused = call(0, "rejected_budget"); refused.payload = { ...(refused.payload as ModelCall), cost: null, tokens: null, error: "tree_budget_reached" }; await fake.emit(child, [refused]);
    await until("blocked API helper stopped", async () => (await tree(id)).body.agents.find((a: { session: string }) => a.session === child).killing === true);
    const rootEvents = await events(s, p, id); assert.equal(rootEvents.some((e) => e.type === "close_request"), false);
    assert.equal(rootEvents.some((e) => e.type === "swarm" && e.payload.kind === "limit" && e.payload.scope === id), false, "a grant refusal is not proof that the full root allowance is spent");
    assert.ok(rootEvents.some((e) => e.type === "error" && e.payload.where === "api_helper_budget" && e.payload.message.includes("tree-blocked")));
    assert.equal((await events(s, p, firstId)).some((e) => e.type === "close_request"), false);
    assert.equal((await fake.coord(id, "board__add", { task: "tree-refusal-report", title: "The subscription parent can report a helper reservation refusal" })).ok, true);
  });

  test("reported recovered reserves are visible without double-counting known model cost", async () => {
    const { id } = await root({ api_helpers: { kind: "enabled", max_helper_nanousd: 750_000_000 } });
    const paid = await api(id, "recovered"); assert.equal(paid.ok, true); const child = (paid.data as { session: SessionId }).session; await start(child); await fake.emit(child, [call(9_143_640)]);
    await until("actual recovered-task cost", async () => (await tree(id)).body.spent.nanousd === 9_143_640);
    async function report(want: number, spent: number) {
      const reply = fake.next<Extract<CpToNode, { t: "budget_grant" }>>((f) => f.t === "budget_grant" && f.root === id, 10_000, true);
      fake.send({ t: "budget_lease", root: id, want: { tokens: 0, nanousd: want }, held: { tokens: 0, nanousd: 0 }, spent: { tokens: 0, nanousd: spent } }); return (await reply).lease;
    }
    for (let i = 0; i < 3; i++) await report(1_000_000_000, 9_143_640);
    await report(0, 769_943_640);
    assert.equal((await tree(id)).body.spent.nanousd, 769_943_640);
    const catalog = await fake.coord(id, "agents__catalog", {}); assert.equal(catalog.ok, true); assert.equal((catalog.data as { api_helpers: { remaining_nanousd: number } }).api_helpers.remaining_nanousd, 230_056_360);
    await report(0, 769_943_640);
    assert.equal((await tree(id)).body.spent.nanousd, 769_943_640, "a repeated report overlaps the same model event and reserve");
    const over = await api(id, "over-recovered", { budget: { nanousd: 250_000_000 } }); assert.equal(over.ok, false); assert.equal(over.code, "limit");
  });

  test("reported API usage adds each node's non-overlapping accounting floor", async () => {
    const { id } = await root({ repo: { provider: "remote", repo: "app", base: "refs/heads/main" }, nodes: "any", api_helpers: { kind: "enabled", max_helper_nanousd: 750_000_000 } });
    const snapshot = { repo: "app", base: "0123456789abcdef0123456789abcdef01234567" } as ForkRef;
    const first = await fake.coord(id, "agents__spawn", { name: "local-accounted", harness: "claude-code", model: "deepseek-flash", funding: "api", budget: { nanousd: 250_000_000 }, workspace: "fork", brief }, undefined, 30_000, snapshot); assert.equal(first.ok, true); const firstId = (first.data as { session: SessionId }).session; await start(firstId); await fake.emit(firstId, [call(9_143_640)]);
    const code = await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } }); const enrolled = await claimNode(s, code.body.code, "accounted-remote"); assert.equal(enrolled.res.status, 200);
    const remote = await FakeNode.connect(s.url, enrolled.token, enrolled.node as NodeId);
    try {
      await remote.hello("accounted-remote", CAPS);
      const second = await fake.coord(id, "agents__spawn", { name: "remote-accounted", harness: "claude-code", model: "deepseek-flash", funding: "api", budget: { nanousd: 250_000_000 }, workspace: "fork", node: enrolled.node, brief }, undefined, 30_000, snapshot); assert.equal(second.ok, true, second.text); const secondId = (second.data as { session: SessionId }).session; const job = await remote.job(secondId); remote.ack(job);
      await remote.emit(secondId, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
      const grant = remote.next<Extract<CpToNode, { t: "budget_grant" }>>((f) => f.t === "budget_grant" && f.root === id, 10_000, true);
      remote.send({ t: "budget_lease", root: id, want: { tokens: 0, nanousd: 250_000_000 }, held: { tokens: 0, nanousd: 0 }, spent: { tokens: 0, nanousd: 100_000_000 } }); await grant;
      assert.equal((await tree(id)).body.spent.nanousd, 109_143_640, "node A's model event is additional to node B's recovered usage");
      await remote.emit(secondId, [call(50_000_000)]);
      await until("known remote model event", async () => (await tree(id)).body.agents.find((a: { session: string }) => a.session === secondId).spent.nanousd === 50_000_000);
      assert.equal((await tree(id)).body.spent.nanousd, 109_143_640, "node B's known model event overlaps its reported usage");
    } finally { remote.close(); }
  });

  test("retained uncertain API reservations remain charged and cannot be spent again", async () => {
    const { id } = await root({ api_helpers: { kind: "enabled", max_helper_nanousd: 750_000_000 } });
    const spawned = await api(id, "uncertain"); assert.equal(spawned.ok, true); const child = (spawned.data as { session: SessionId }).session; await start(child);
    const event = call(600_000_000, "client_aborted"); event.payload = { ...(event.payload as ModelCall), partial: true, error: "usage_uncertain_full_reservation_retained" };
    await fake.emit(child, [event]);
    await until("conservative retained charge", async () => (await tree(id)).body.spent.nanousd === 600_000_000);
    const refused = await api(id, "cannot-reuse", { budget: { nanousd: 500_000_000 } }); assert.equal(refused.ok, false); assert.equal(refused.code, "limit");
    assert.equal((await events(s, p, id)).some((e) => e.type === "close_request"), false);
  });

});
