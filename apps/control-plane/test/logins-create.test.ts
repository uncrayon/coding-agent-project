// M5.2 W1a (docs/M5.2-PLAN.md §1.4, §1.10): a session created on a plan login. The pure placement and
// refusal rules, then the same rules end to end on real workerd with scripted nodes that offer logins.
import { emptyView, parseApi, reduceSession, type Event, type ForkRef, type HarnessId, type LoginOffer, type NodeCapabilities, type NodeId, type SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { AGENT_CAPABILITIES, FakeNode, loginOffer, withLogins, type Draft } from "../dev/fake-node.ts";
import { firstRefusal, forbiddenByPolicy, loginsOffFor, offerRefusal, parseLoginsOff, speaksLogin, type LoginSource } from "../src/logins.ts";
import { place, type Need, type NodeRow } from "../src/placement.ts";
import { EMPTY, step } from "../src/summary.ts";
import { ulid } from "../src/util.ts";
import { claimNode, events, paired, stack, until, type Paired, type Stack } from "./lib.ts";

const LOGIN: LoginSource = { kind: "login", provider: "openai" };
const MODEL = "gpt-5-codex";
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
const REMOTE = { provider: "remote", repo: "app", base: "refs/heads/main" };

/** A node running `harnesses` (each ready) with the given offers on `codex` and `dsh`. */
function caps(offers: LoginOffer[] | null, feature = true, harnesses = ["claude-code", "codex", "dsh"]): NodeCapabilities {
  const base: NodeCapabilities = {
    ...AGENT_CAPABILITIES,
    harnesses: AGENT_CAPABILITIES.harnesses.filter((h) => harnesses.includes(h.id)),
    workspaces: [
      { provider: "git-worktree", ready: true, detail: null },
      { provider: "repo", ready: true, detail: null },
    ],
  };
  return withLogins(base, offers ? { codex: offers, dsh: offers } : {}, feature);
}

const id = (n: number) => `node:0000000000000000000000000${n}` as NodeId;
const row = (n: number, c: NodeCapabilities | null, o: Partial<NodeRow> = {}): NodeRow => ({ node: id(n), name: `n${n}`, caps: c, online: true, last_seen: "2026-11-05T00:00:00.000Z", live_sessions: 0, ...o });
const need = (o: Partial<Need> = {}): Need => ({ harness: "codex" as HarnessId, model: MODEL, provider: "git-worktree", pinned: null, spawner: null, allowed: "any", exclude: [], source: LOGIN, ...o });
const signedIn = [loginOffer("signed_in")];

describe("login placement rules", () => {
  test("a login source is placed only where its harness offers it signed in", () => {
    const rows = [
      row(1, caps([loginOffer("signed_out")])),
      row(2, caps([loginOffer("expired")])),
      row(3, caps(null)),
      row(4, caps(signedIn, false)),
      row(5, null),
      row(6, caps(signedIn), { live_sessions: 9 }),
    ];
    const p = place(need(), rows);
    assert.deepEqual(p.ok && [p.node, p.reason], [id(6), "capability"]);
    assert.deepEqual(
      p.candidates.map((c) => [c.node, c.eligible]),
      [[id(1), false], [id(2), false], [id(3), false], [id(4), false], [id(5), false], [id(6), true]],
    );
    const none = place(need(), rows.slice(0, 5));
    assert.deepEqual(!none.ok && none.error, "no_capable_node");
    const gateway = place(need({ source: { kind: "gateway" } }), rows.slice(0, 1));
    assert.deepEqual(gateway.ok && gateway.node, id(1), "the gateway needs no offer");
  });

  test("with two machines the signed-in one is chosen", () => {
    const quiet = row(1, caps([loginOffer("signed_out")]), { live_sessions: 0 });
    const busy = row(2, caps(signedIn), { live_sessions: 7 });
    const p = place(need(), [quiet, busy]);
    assert.deepEqual(p.ok && [p.node, p.reason], [id(2), "capability"]);
    const pinned = place(need({ pinned: id(1) }), [quiet, busy]);
    assert.deepEqual(!pinned.ok && pinned.error, "no_capable_node", "a pinned machine without the offer is not chosen");
  });

  test("the first refusal is the first speaking machine's offer", () => {
    const refuses = (state: LoginOffer["state"]) => firstRefusal([row(1, caps([loginOffer(state)]))], "codex", LOGIN, MODEL);
    for (const state of ["signed_out", "expired", "not_eligible", "unavailable", "no_sandbox", "sandbox_failed"] as const) assert.equal(refuses(state), state);
    assert.equal(refuses("signed_in"), null, "signed in with a listed model is no refusal");
    assert.equal(firstRefusal([row(1, caps(signedIn, false)), row(2, caps([loginOffer("expired")]))], "codex", LOGIN, MODEL), "expired", "a machine without the feature does not speak first");
    assert.equal(firstRefusal([row(1, caps(signedIn, false))], "codex", LOGIN, MODEL), "node_too_old");
    assert.equal(firstRefusal([row(1, null)], "codex", LOGIN, MODEL), "node_too_old", "unknown capabilities");
    assert.equal(firstRefusal([row(1, caps(null))], "codex", LOGIN, MODEL), "forbidden_by_policy", "the feature without an offer on the harness");
    assert.equal(firstRefusal([row(1, caps([loginOffer("signed_in", ["gpt-5"])]))], "codex", LOGIN, MODEL), "unavailable", "an unlisted model");
    assert.equal(firstRefusal([], "codex", LOGIN, MODEL), null);
    assert.equal(offerRefusal(row(1, caps(signedIn)), "dsh", LOGIN, MODEL), null);
    assert.equal(offerRefusal(row(1, caps(signedIn)), "claude-code", LOGIN, MODEL), "forbidden_by_policy", "no offer on the harness");
  });

  test("LOGINS_OFF names only providers in the closed set", () => {
    assert.deepEqual(parseLoginsOff(undefined), []);
    assert.deepEqual(parseLoginsOff(" openai , anthropic,, "), ["openai", "anthropic"]);
    assert.deepEqual(parseLoginsOff("google, anthropic"), ["anthropic"]);
    assert.deepEqual(parseLoginsOff("nobody"), []);
  });
});

const CLAUDE: LoginSource = { kind: "login", provider: "anthropic" };

/** A node whose Claude Code offers the Claude login in `state`; `feature` names `logins_anthropic`. */
function claudeCaps(state: LoginOffer["state"], feature = true): NodeCapabilities {
  const c = caps(null);
  return {
    ...c,
    features: [...new Set([...(c.features ?? []), ...(feature ? ["logins_anthropic"] : [])])],
    harnesses: c.harnesses.map((h) => (h.id === "claude-code" ? { ...h, logins: [loginOffer(state, ["opus", "sonnet", "haiku"], "anthropic")] } : h)),
  };
}

describe("Claude login rules (docs/CLAUDE-PLAN-LOGIN.md §7.6)", () => {
  test("the Claude login is forbidden for every harness but claude-code, and when off", () => {
    for (const harness of ["codex", "pi", "dsh", "opencode", "test-panic", ""]) assert.equal(forbiddenByPolicy(CLAUDE, harness, []), true, harness);
    assert.equal(forbiddenByPolicy(CLAUDE, "claude-code", []), false);
    assert.equal(forbiddenByPolicy(CLAUDE, "claude-code", ["anthropic"]), true, "LOGINS_OFF=anthropic");
    assert.equal(forbiddenByPolicy(CLAUDE, "claude-code", ["openai"]), false);
    assert.equal(forbiddenByPolicy(LOGIN, "claude-code", []), true, "and the ChatGPT login is not Claude Code's");
  });

  test("a Claude login job needs a node that names logins_anthropic", () => {
    assert.equal(offerRefusal(row(1, claudeCaps("signed_in")), "claude-code", CLAUDE, "sonnet"), null);
    assert.equal(offerRefusal(row(1, claudeCaps("signed_in", false)), "claude-code", CLAUDE, "sonnet"), "node_too_old");
    assert.equal(offerRefusal(row(1, claudeCaps("signed_in")), "claude-code", CLAUDE, "gpt-5-codex"), "unavailable", "a model the plan offer does not list");
    assert.equal(offerRefusal(row(1, claudeCaps("signed_out")), "claude-code", CLAUDE, "sonnet"), "signed_out");
    assert.equal(offerRefusal(row(1, claudeCaps("signed_in")), "codex", CLAUDE, "sonnet"), "forbidden_by_policy", "no Claude offer on codex");
    assert.equal(firstRefusal([row(1, claudeCaps("signed_in", false)), row(2, claudeCaps("not_eligible"))], "claude-code", CLAUDE, "sonnet"), "not_eligible", "a node that cannot speak it does not speak first");
    const p = place(need({ harness: "claude-code" as HarnessId, model: "sonnet", source: CLAUDE }), [row(1, claudeCaps("signed_in", false)), row(2, claudeCaps("signed_in"))]);
    assert.deepEqual(p.ok && p.node, id(2));
  });

  test("an old node is never sent anthropic in logins_off or a set_login", () => {
    assert.deepEqual(loginsOffFor(["openai", "anthropic"], ["logins"]), ["openai"]);
    assert.deepEqual(loginsOffFor(["openai", "anthropic"], ["logins", "logins_anthropic"]), ["openai", "anthropic"]);
    assert.equal(speaksLogin(["logins"], "anthropic"), false);
    assert.equal(speaksLogin(["logins_anthropic"], "anthropic"), false, "the base feature too");
    assert.equal(speaksLogin(["logins"], "openai"), true);
  });
});

describe("login create on workerd", () => {
  let s: Stack;
  let p: Paired;
  const fakes: FakeNode[] = [];
  const nodes: Record<string, NodeId> = {};
  const fake = (name: string) => fakes.find((f) => f.node === nodes[name])!;

  async function enroll(name: string): Promise<{ node: NodeId; token: string }> {
    const code = await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } });
    const n = await claimNode(s, code.body.code, name);
    assert.equal(n.res.status, 200, JSON.stringify(n.res.body));
    return { node: n.node as NodeId, token: n.token };
  }

  /** Sends `c` as the node's whole capability set and waits until the projection shows it. */
  async function offers(name: string, c: NodeCapabilities): Promise<void> {
    fake(name).capabilities(c);
    const want = JSON.stringify(c.harnesses.map((h) => h.logins ?? null));
    await until(`${name}'s capabilities`, async () => {
      const view = (await s.api("/api/nodes", { cookie: p.cookie })).body.find((n: { node: string }) => n.node === nodes[name]);
      return JSON.stringify(view.capabilities.harnesses.map((h: { logins?: unknown }) => h.logins ?? null)) === want && JSON.stringify(view.capabilities.features) === JSON.stringify(c.features);
    });
  }

  const create = (body: Record<string, unknown>) =>
    s.api("/api/sessions", { cookie: p.cookie, body: { client_request_id: `crq-${Math.random()}`, prompt: "lead", node: null, harness: "codex", model: MODEL, repo: REMOTE, limits: LIMITS, approval_floor: "none", ...body } });
  const login = (body: Record<string, unknown> = {}) => create({ source: LOGIN, ...body });

  before(async () => {
    s = await stack({ ALETHIO_CP_ID: "local", ALETHIO_CP_INDEX: "1" });
    p = await paired(s);
    nodes.n1 = p.node as NodeId;
    for (const name of ["n2", "n3"]) {
      const n = await enroll(name);
      nodes[name] = n.node;
      fakes.push(await FakeNode.connect(s.url, n.token, n.node));
    }
    fakes.unshift(await FakeNode.connect(s.url, p.token, p.node as NodeId));
    for (const name of ["n1", "n2", "n3"]) await fake(name).hello(name, caps([loginOffer("signed_out")]));
  });

  after(async () => {
    for (const f of fakes) f.close();
    await s?.stop();
  });

  test("create answers login_unavailable with the first refusal", async () => {
    await offers("n1", caps([loginOffer("signed_out")]));
    await offers("n2", caps([loginOffer("expired")]));
    await offers("n3", caps([loginOffer("not_eligible")]));
    const first = await login();
    assert.deepEqual([first.status, first.body], [409, { error: "login_unavailable", provider: "openai", why: "signed_out" }]);
    await offers("n1", caps([loginOffer("no_sandbox")]));
    assert.equal((await login()).body.why, "no_sandbox");
    const pinned = await login({ node: nodes.n2 });
    assert.deepEqual([pinned.status, pinned.body.why], [409, "expired"], "a pinned machine speaks alone");
    assert.equal((await s.api("/api/sessions", { cookie: p.cookie })).body.length, 0, "a refused create starts nothing");
    for (const name of ["n1", "n2", "n3"]) await offers(name, caps(signedIn, false));
    assert.equal((await login()).body.why, "node_too_old");
  });

  test("a forbidden pair is refused before placement", async () => {
    for (const name of ["n1", "n2", "n3"]) await offers(name, caps(signedIn));
    const r = await login({ harness: "claude-code", model: "deepseek-flash" });
    assert.deepEqual([r.status, r.body], [409, { error: "login_unavailable", provider: "openai", why: "forbidden_by_policy" }]);
    const nowhere = await login({ harness: "claude-code", node: nodes.n3, nodes: [nodes.n1] });
    assert.equal(nowhere.body.why, "forbidden_by_policy", "before the machine rules too");
    assert.equal((await s.api("/api/sessions", { cookie: p.cookie })).body.length, 0);
  });

  test("the Claude login is refused for every harness but claude-code, and placed only on a node that speaks it", async () => {
    for (const name of ["n1", "n2", "n3"]) await offers(name, claudeCaps("signed_in"));
    for (const harness of ["codex", "dsh", "pi"]) {
      const r = await create({ source: CLAUDE, harness, model: "sonnet" });
      assert.deepEqual([r.status, r.body], [409, { error: "login_unavailable", provider: "anthropic", why: "forbidden_by_policy" }], harness);
    }
    assert.equal((await s.api("/api/sessions", { cookie: p.cookie })).body.length, 0, "nothing started");
    await offers("n1", claudeCaps("signed_in", false));
    await offers("n2", claudeCaps("signed_out"));
    await offers("n3", claudeCaps("signed_in"));
    const pinned = await create({ source: CLAUDE, harness: "claude-code", model: "sonnet", node: nodes.n1 });
    assert.deepEqual([pinned.status, pinned.body.why], [409, "node_too_old"]);
    const r = await create({ source: CLAUDE, harness: "claude-code", model: "sonnet" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const job = await fake("n3").job(r.body.session);
    assert.deepEqual(job.body.kind === "start_session" && [job.body.harness, job.body.source], ["claude-code", CLAUDE]);
    fake("n3").ack(job);
  });

  test("with two machines the signed-in one is chosen (end to end)", async () => {
    await offers("n1", caps([loginOffer("signed_out")]));
    await offers("n2", caps(signedIn));
    await offers("n3", caps([loginOffer("expired")]));
    const r = await login();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const session = r.body.session as SessionId;
    const job = await fake("n2").job(session);
    assert.deepEqual(job.body.kind === "start_session" && job.body.source, LOGIN);
    fake("n2").ack(job);
    const placement = (await events(s, p, session)).find((e) => e.type === "placement");
    assert.equal(placement.payload.node, nodes.n2);
    assert.deepEqual(placement.payload.need.source, LOGIN);
  });

  test("a login job goes only to a node with the logins feature", async () => {
    await offers("n1", caps(signedIn, false));
    await offers("n2", caps(signedIn));
    await offers("n3", caps([loginOffer("signed_out")], false));
    const r = await login();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const job = await fake("n2").job(r.body.session);
    assert.deepEqual(job.body.kind === "start_session" && job.body.source, LOGIN);
    fake("n2").ack(job);
    const pinned = await login({ node: nodes.n1 });
    assert.deepEqual([pinned.status, pinned.body.why], [409, "node_too_old"], "offers without the feature do not count");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fake("n1").frames.some((f) => f.t === "job"), false, "the node without the feature got no job");
  });

  test("a subscription tree has no dollar fence and its helpers cannot fall back to API keys", async () => {
    await offers("n1", caps(signedIn));
    const r = await login({ node: nodes.n1, conversation: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const created = parseApi("create_session_response", JSON.stringify(r.body));
    assert.ok(created.ok, created.ok ? "" : created.message);
    const root = created.value.session;
    const job = await fake("n1").job(root);
    assert.ok(job.body.kind === "start_session");
    assert.deepEqual(job.body.source, LOGIN);
    assert.deepEqual(job.body.agent?.limits, { tokens: null, nanousd: null });
    fake("n1").ack(job);
    await fake("n1").emit(root, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
    const tree = await s.api(`/api/trees/${root.slice("session:".length)}`, { cookie: p.cookie });
    assert.deepEqual(tree.body.limits.budget, { ...LIMITS.budget, nanousd: null });
    const brief = { goal: "read the project", acceptance: [{ id: "c", text: "report the result" }], report: "one line" };
    const supported = await fake("n1").coord(root, "agents__spawn", { name: "plan-helper", harness: "dsh", model: MODEL, workspace: "fork", brief }, undefined, 30_000, { repo: "app", base: "0123456789abcdef0123456789abcdef01234567" } as ForkRef);
    assert.ok(supported.ok, supported.text);
    assert.ok(supported.data && typeof supported.data === "object" && !Array.isArray(supported.data));
    const parsed = parseApi("create_session_response", JSON.stringify({ session: supported.data.session }));
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.message);
    const child = parsed.value.session;
    const childJob = await fake("n1").job(child);
    assert.ok(childJob.body.kind === "start_session");
    assert.deepEqual(childJob.body.source, LOGIN);
    assert.deepEqual(childJob.body.agent?.limits, { tokens: null, nanousd: null });
    fake("n1").ack(childJob);
    await fake("n1").emit(child, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
    const placement = (await events(s, p, child)).find((event) => event.type === "placement");
    assert.deepEqual(placement.payload.need.source, LOGIN);
    for (const [name, harness] of [["keyed-harness", "claude-code"], ["keyed-model", "codex"]]) {
      const refused = await fake("n1").coord(child, "agents__spawn", { name, harness, model: "deepseek-flash", workspace: "fork", brief });
      assert.equal(refused.ok, false);
      assert.match(refused.text, /subscription/);
      assert.match(refused.text, /API-key fallback is disabled/);
    }
    const childFrames = fake("n1").frames.filter((frame) => frame.t === "job" && frame.body.kind === "start_session" && frame.body.agent?.root === root);
    assert.equal(childFrames.length, 2, "refused API helpers must not receive start jobs");
  });

  test("a login create whose model no eligible offer lists is login_unavailable unavailable", async () => {
    await offers("n1", caps([loginOffer("signed_in", ["gpt-5"])]));
    await offers("n2", caps([loginOffer("signed_in", ["gpt-5", "gpt-5-mini"])]));
    await offers("n3", caps([loginOffer("expired")]));
    const r = await login();
    assert.deepEqual([r.status, r.body.why], [409, "unavailable"]);
    const listed = await login({ model: "gpt-5-mini" });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    fake("n2").ack(await fake("n2").job(listed.body.session));
  });

  test("a node refusal at start fails the session with its reason", async () => {
    await offers("n2", caps(signedIn));
    const r = await login();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const session = r.body.session as SessionId;
    const job = await fake("n2").job(session);
    fake("n2").ack(job);
    await fake("n2").emit(session, [{ type: "status", payload: { state: "failed", detail: "login_unavailable busy" } }]);
    const listed = await until("the failed session", async () => (await s.api("/api/sessions", { cookie: p.cookie })).body.find((x: { session: string; state: string }) => x.session === session && x.state === "failed"));
    assert.deepEqual(listed.source, LOGIN);
    const failed = (await events(s, p, session)).filter((e) => e.type === "status").at(-1);
    assert.deepEqual([failed.payload.state, failed.payload.detail], ["failed", "login_unavailable busy"]);
  });

  test("an absent source is the gateway", async () => {
    await offers("n1", caps([loginOffer("signed_out")]));
    const absent = await create({ harness: "claude-code", model: "deepseek-flash", node: nodes.n1 });
    assert.equal(absent.status, 200, JSON.stringify(absent.body));
    const job = await fake("n1").job(absent.body.session);
    assert.equal(job.body.kind === "start_session" && "source" in job.body, false, "no source key on a gateway job");
    assert.deepEqual(job.body.kind === "start_session" && job.body.agent?.limits, { tokens: null, nanousd: 50_000_000 });
    fake("n1").ack(job);
    const placed = await create({ harness: "claude-code", model: "deepseek-flash", source: null });
    const placement = (await events(s, p, placed.body.session)).find((e) => e.type === "placement");
    assert.deepEqual(placement.payload.need.source, { kind: "gateway" });
    const explicit = await create({ harness: "claude-code", model: "deepseek-flash", node: nodes.n1, source: { kind: "gateway" } });
    const sent = await fake("n1").job(explicit.body.session);
    assert.deepEqual(sent.body.kind === "start_session" && sent.body.source, { kind: "gateway" }, "an explicit source is retained in the start job");
    const list = (await s.api("/api/sessions", { cookie: p.cookie })).body as { session: string; source: unknown }[];
    assert.equal(list.find((x) => x.session === absent.body.session)!.source, null);
    assert.deepEqual(list.find((x) => x.session === explicit.body.session)!.source, { kind: "gateway" });
  });

  test("summaries carry the source", async () => {
    await offers("n2", caps(signedIn));
    const r = await login();
    const session = r.body.session as SessionId;
    fake("n2").ack(await fake("n2").job(session));
    const listed = () => s.api("/api/sessions", { cookie: p.cookie }).then((x) => x.body.find((y: { session: string }) => y.session === session));
    assert.deepEqual((await listed()).source, LOGIN, "queued");
    await fake("n2").emit(session, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
    const running = await until("the running summary", async () => ((await listed()).state === "running" ? await listed() : null));
    assert.deepEqual(running.source, LOGIN, "after the session's own summary replaced the queued one");
  });

  test("plan calls count as unpriced calls", async () => {
    await offers("n2", caps(signedIn));
    const r = await login();
    const session = r.body.session as SessionId;
    fake("n2").ack(await fake("n2").job(session));
    const call = (cost: unknown): Draft => ({
      type: "model_call",
      payload: {
        call_id: `mc_${ulid()}`,
        wire: "openai_responses",
        provider: "openai-chatgpt",
        requested_model: MODEL,
        upstream_model: MODEL,
        served_model: MODEL,
        stream: true,
        request_effort: null,
        request_tools: [],
        status: 200,
        outcome: "ok",
        partial: false,
        tokens: { input_total: 100, input_cache_hit: 0, input_cache_miss: 100, input_cache_write: 0, output: 10, reasoning: null },
        cost,
        usage_raw: null,
        started_at: new Date().toISOString(),
        ttfb_ms: 1,
        duration_ms: 2,
        request_bytes: 1,
        response_bytes: 1,
        error: null,
      },
    });
    await fake("n2").emit(session, [{ type: "status", payload: { state: "running", turn: 1 } }, call(null), call(null), call({ nanousd: 7, price_id: "x", tier: "off_peak" })]);
    const summary = await until("the folded spend", async () => {
      const x = (await s.api("/api/sessions", { cookie: p.cookie })).body.find((y: { session: string }) => y.session === session);
      return x.spend_nanousd === 7 ? x : null;
    });
    assert.equal(summary.spend_nanousd, 7, "only the priced call adds to the list's spend");
    const log = (await events(s, p, session)) as Event[];
    const view = log.reduce((v, e) => reduceSession(v, e), emptyView(session));
    assert.deepEqual([view.spend.calls, view.spend.priced_calls, view.spend.nanousd], [3, 1, 7]);
    const plan = log.filter((e) => e.type !== "model_call" || e.payload.cost === null);
    assert.deepEqual([plan.filter((e) => e.type === "model_call").length, plan.reduce((f, e) => step(f, e), EMPTY).spend_nanousd], [2, 0], "calls without a price fold to no spend");
  });
});

describe("login create with the provider turned off", () => {
  let s: Stack;
  let p: Paired;
  let node: FakeNode;

  before(async () => {
    s = await stack({ ALETHIO_CP_ID: "local", ALETHIO_CP_INDEX: "1", LOGINS_OFF: "openai" });
    p = await paired(s);
    node = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await node.hello("laptop", caps(signedIn));
  });
  after(async () => {
    node.close();
    await s?.stop();
  });

  test("a create for a provider in LOGINS_OFF is forbidden_by_policy", async () => {
    const body = { client_request_id: "crq-off", prompt: "lead", node: p.node, harness: "codex", model: MODEL, repo: REMOTE, limits: LIMITS, approval_floor: "none" };
    const off = await s.api("/api/sessions", { cookie: p.cookie, body: { ...body, source: LOGIN } });
    assert.deepEqual([off.status, off.body], [409, { error: "login_unavailable", provider: "openai", why: "forbidden_by_policy" }], "although the machine offers it signed in");
    const gateway = await s.api("/api/sessions", { cookie: p.cookie, body: { ...body, client_request_id: "crq-gw", model: "deepseek-flash" } });
    assert.equal(gateway.status, 200, "the gateway is untouched");
  });
});
