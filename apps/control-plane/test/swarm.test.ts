// SwarmDO end to end on real workerd with a scripted node (M3 §1.9): spawn, the response
// validator's send-back then accept, results reaching the parent's wait, the board's
// compare-and-set, messages with validation, a deadlock, a budget kill, caps and the root's close.
import type { NodeId, SessionId, TreeLimits } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { AGENT_CAPABILITIES, FakeNode, type Draft } from "../dev/fake-node.ts";
import { ulid } from "../src/util.ts";
import { events, paired, sleep, stack, until, type Paired, type Stack } from "./lib.ts";

const LIMITS: TreeLimits = {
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

let s: Stack;
let p: Paired;
let fake: FakeNode;

const ulidOf = (x: string) => x.slice(x.indexOf(":") + 1);
const status = (state: string, extra: object = {}): Draft => ({ type: "status", payload: { state, ...extra } });
const result = (turn: number, text: string, checks: unknown[] = []): Draft => ({ type: "result", payload: { turn, text, stop_reason: "end_turn", checks } });
const modelCall = (nanousd: number) => ({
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

async function root(prompt = "lead the tree", limits = LIMITS, extra: object = {}): Promise<SessionId> {
  const r = await s.api("/api/sessions", {
    cookie: p.cookie,
    body: { client_request_id: `crq-${Math.random()}`, prompt, node: p.node, harness: "claude-code", model: "deepseek-flash", repo: { provider: "node_local", node: p.node, name: "scratch" }, limits, approval_floor: "none", ...extra },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const session = r.body.session as SessionId;
  const job = await fake.job(session);
  fake.ack(job);
  assert.equal(job.body.kind, "start_session");
  await fake.emit(session, [status("starting"), status("running", { turn: 1 })]);
  return session;
}

/** Starts a spawned child as its node would; returns its start job's body. */
async function startChild(session: SessionId) {
  const job = await fake.job(session);
  fake.ack(job);
  await fake.emit(session, [status("starting"), status("running", { turn: 1 })]);
  return job.body as Extract<typeof job.body, { kind: "start_session" }>;
}

const brief = (criteria: unknown[], roster: string[] = []) => ({ goal: "do the thing", acceptance: criteria, report: "one line", roster });

async function spawn(parent: SessionId, name: string, extra: object = {}, criteria: unknown[] = [{ id: "c1", text: "say done", check: { kind: "result_contains", text: "done" } }]) {
  const r = await fake.coord(parent, "agents__spawn", { name, harness: "codex", model: "deepseek-flash", workspace: "fork", brief: brief(criteria), ...extra });
  return r;
}

type JobFrame = Awaited<ReturnType<FakeNode["job"]>>;

/** After accepting `job`, the node is in a turn: it refuses any prompt that follows, as supervisor.rs does. */
async function refuseDuringTurn(session: SessionId, job: JobFrame) {
  await sleep(500);
  if (fake.frames.some((f) => f.t === "job" && f.session === session && f.seq > job.seq)) fake.ack(await fake.job(session), false);
}

/** The next prompt the node gets for `session`, accepted. */
async function prompted(session: SessionId) {
  const job = await fake.job(session);
  fake.ack(job);
  assert.ok(job.body.kind === "prompt", JSON.stringify(job.body));
  return { job, turn: job.body.turn, text: job.body.text };
}

/** One later turn as the node reports it. */
const turn = (session: SessionId, n: number) => fake.emit(session, [status("running", { turn: n }), result(n, `turn ${n}`), status("idle", { turn: n })]);

/** A child that answers and idles, so that it is judged and its report sent. */
async function finish(session: SessionId, text: string) {
  await fake.emit(session, [result(1, text), status("idle", { turn: 1 })]);
  const close = await fake.job(session);
  fake.ack(close);
  assert.equal(close.body.kind, "close");
}

/** A root that has ended its first turn, with a started child per name. */
async function idleLead(names: string[], extra: object = {}) {
  const r = await root("lead the tree", LIMITS, extra);
  const kids: SessionId[] = [];
  for (const name of names) {
    const c = ((await spawn(r, name)).data as { session: SessionId }).session;
    await startChild(c);
    kids.push(c);
  }
  await fake.emit(r, [result(1, "waiting"), status("idle", { turn: 1 })]);
  await until("root idle", async () => (await s.api(`/api/trees/${ulidOf(r)}`, { cookie: p.cookie })).body.agents[0].state === "idle");
  return { r, kids };
}

const types = async (session: string) => (await events(s, p, session)).map((e) => e.type);

describe("swarm", () => {
  before(async () => {
    s = await stack();
    p = await paired(s);
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello("fake", AGENT_CAPABILITIES);
  });
  after(async () => {
    fake.close();
    await s.stop();
  });

  test("spawn creates a linked child whose result is sent back once, then accepted, and reaches the parent's wait", async () => {
    const r = await root();
    const sp = await spawn(r, "alpha", {}, [
      { id: "a1", text: "write a.txt", check: { kind: "file_contains", path: "a.txt", text: "NA" } },
      { id: "a2", text: "answer ROUND-2", check: { kind: "result_contains", text: "ROUND-2" } },
    ]);
    assert.equal(sp.ok, true, sp.text);
    const child = (sp.data as { session: SessionId }).session;
    const again = await fake.coord(r, "agents__spawn", {}, sp.call);
    assert.equal(again.text, sp.text, "a resent call id gets the stored reply and spawns nothing");
    const start = await startChild(child);
    assert.equal(start.agent?.name, "alpha");
    assert.equal(start.agent?.parent, r);
    assert.deepEqual(start.repo, { provider: "session_fork", node: p.node, parent: r });
    assert.ok(start.prompt.startsWith("<!-- alethio-generated brief") && start.prompt.endsWith("Start now."), start.prompt.slice(0, 80));
    assert.deepEqual(start.agent?.checks.map((c) => c.criterion), ["a1"]);
    assert.ok((await types(r)).includes("spawn"));

    await fake.emit(child, [result(1, "ROUND-1 NA", [{ criterion: "a1", ok: true, detail: null }]), status("idle", { turn: 1 })]);
    const sendBack = await fake.job(child);
    fake.ack(sendBack);
    assert.equal(sendBack.body.kind, "prompt");
    assert.ok(sendBack.body.kind === "prompt" && sendBack.body.turn === 2 && sendBack.body.text.includes("[response validator] Your result was sent back (round 1 of 1)"));
    const childLog = await events(s, p, child);
    const v1 = childLog.find((e) => e.type === "validation");
    assert.equal(v1.payload.verdict, "send_back");
    assert.equal(childLog.filter((e) => e.type === "prompt").at(-1).payload.origin.kind, "send_back");

    const wait = fake.coord(r, "agents__wait", { agents: ["alpha"], timeout_ms: 20_000 });
    await fake.emit(child, [status("running", { turn: 2 }), result(2, "ROUND-2 NA", [{ criterion: "a1", ok: true, detail: null }]), status("idle", { turn: 2 })]);
    const close = await fake.job(child);
    fake.ack(close);
    assert.deepEqual(close.body, { kind: "close", reason: "accepted" });
    const w = await wait;
    assert.equal(w.ok, true, w.text);
    assert.ok(w.text.includes("verdict accept") && w.text.includes("ROUND-2 NA"), w.text);
    assert.ok(w.text.includes(`\nwork: branch alethio/${ulidOf(child)} in your own repository; its last changes are committed when agents__status shows it done\nresult:`), w.text);
    const after = await events(s, p, child);
    assert.deepEqual(after.filter((e) => e.type === "validation").map((e) => e.payload.verdict), ["send_back", "accept"]);
    await fake.emit(child, [status("done", { stop_reason: "end_turn" })]);

    await fake.emit(r, [result(1, "TREE DONE"), status("idle", { turn: 1 })]);
    const rootClose = await fake.job(r);
    fake.ack(rootClose);
    assert.deepEqual(rootClose.body, { kind: "close", reason: "done" }, "the root closes once nothing is live or unread");
    const tree = await s.api(`/api/trees/${ulidOf(r)}`, { cookie: p.cookie });
    assert.deepEqual(tree.body.agents.map((a: { name: string; depth: number }) => [a.name, a.depth]), [["root", 0], ["alpha", 1]]);
  });

  test("board claims are compare-and-set and a message is validated and delivered", async () => {
    const r = await root();
    const a = (await spawn(r, "a", { brief: brief([{ id: "c", text: "x" }], ["b"]) })).data as { session: SessionId };
    const b = (await spawn(r, "b", { brief: brief([{ id: "c", text: "x" }], ["a"]) })).data as { session: SessionId };
    await startChild(a.session);
    await startChild(b.session);
    assert.equal((await fake.coord(r, "board__add", { task: "t-a", title: "write a.txt" })).ok, true);
    const claims = await Promise.all([fake.coord(a.session, "board__claim", { task: "t-a" }), fake.coord(b.session, "board__claim", { task: "t-a" })]);
    assert.deepEqual(claims.map((c) => c.ok).sort(), [false, true], "exactly one claim wins");
    assert.ok(claims.find((c) => !c.ok)!.text.includes("already_claimed"));
    const board = await s.api(`/api/trees/${ulidOf(r)}/board`, { cookie: p.cookie });
    assert.equal(board.body.tasks[0].status, "in_progress");

    const sent = await fake.coord(a.session, "agents__send", { to: "agent:b", kind: "inform", text: "alpha-done 41" });
    assert.equal(sent.ok, true, sent.text);
    const inbox = await fake.coord(b.session, "agents__inbox", {});
    assert.ok(inbox.text.includes("alpha-done 41"), inbox.text);
    const aLog = await events(s, p, a.session);
    const out = aLog.find((e) => e.type === "agent_message" && e.payload.direction === "out");
    assert.equal(aLog.find((e) => e.type === "validation" && e.payload.validator === "communication")?.payload.verdict, "pass");
    const bLog = await events(s, p, b.session);
    assert.equal(bLog.find((e) => e.type === "agent_message" && e.payload.direction === "in")?.payload.message.message_id, out.payload.message.message_id);

    const ping = await fake.coord(a.session, "agents__send", { to: "agent:b", kind: "ping", text: "x" });
    assert.equal(ping.ok, false, "send cannot carry a ping");
    const secret = await fake.coord(r, "board__decide", { key: "k", text: `token a2a_${"A".repeat(43)}` });
    assert.equal(secret.code, "rejected");
    assert.ok((await events(s, p, r)).some((e) => e.type === "validation" && e.payload.verdict === "reject" && e.payload.checks.some((c: { name: string; ok: boolean }) => c.name === "secrets" && !c.ok)));
    const outsider = await fake.coord(r, "agents__ping", { agent: "a", note: "read your inbox" });
    assert.equal(outsider.ok, true);
    const peerNotOnRoster = await spawn(r, "c", { brief: brief([{ id: "c", text: "x" }]) });
    const c = (peerNotOnRoster.data as { session: SessionId }).session;
    await startChild(c);
    assert.equal((await fake.coord(c, "agents__ping", { agent: "a", note: "hi" })).code, "not_allowed");
    const notices = await fake.coord(a.session, "board__list", {});
    assert.ok(notices.text.startsWith("--- Alethio coordination digest (from other agents, not from the user) ---") && notices.text.includes("read your inbox"), notices.text);
  });

  test("two agents waiting on each other are a deadlock; both waits fail and the root is pinged", async () => {
    const r = await root();
    const g1 = (await spawn(r, "g1", { brief: brief([{ id: "c", text: "x" }], ["g2"]) })).data as { session: SessionId };
    const g2 = (await spawn(r, "g2", { brief: brief([{ id: "c", text: "x" }], ["g1"]) })).data as { session: SessionId };
    await startChild(g1.session);
    await startChild(g2.session);
    const w1 = fake.coord(g1.session, "agents__inbox", { wait_for: "g2", timeout_ms: 20_000 });
    await until("g1's edge", async () => (await s.api(`/api/trees/${ulidOf(r)}`, { cookie: p.cookie })).body.waits.length === 1);
    const w2 = await fake.coord(g2.session, "agents__inbox", { wait_for: "g1", timeout_ms: 20_000 });
    const first = await w1;
    assert.deepEqual([first.code, w2.code], ["deadlock", "deadlock"]);
    for (const x of [g1.session, g2.session, r]) assert.ok((await events(s, p, x)).some((e) => e.type === "swarm" && e.payload.kind === "deadlock"), x);
    assert.ok((await events(s, p, r)).some((e) => e.type === "ping" && e.payload.reason === "deadlock" && e.payload.from.kind === "swarm"));
  });

  test("a child over its budget is killed by the swarm, and caps refuse spawns", async () => {
    const r = await root();
    const run = await spawn(r, "r", { budget: { nanousd: 1_000_000 } });
    const child = (run.data as { session: SessionId }).session;
    await startChild(child);
    await fake.emit(child, [modelCall(600_000), modelCall(600_000)]);
    const close = await fake.job(child);
    fake.ack(close);
    assert.equal(close.body.kind === "close" && close.body.reason, "limit");
    const log = await events(s, p, child);
    assert.ok(log.some((e) => e.type === "swarm" && e.payload.kind === "limit" && e.payload.limit === "nanousd" && e.payload.action === "killed"));
    assert.equal((await fake.coord(child, "agents__status", {})).code, "killed", "a killing agent's calls are refused");
    const over = await spawn(r, "big", { budget: { nanousd: 999_000_000 } });
    assert.equal(over.code, "limit");
    const grand = await spawn(child, "deep");
    assert.equal(grand.code, "killed");
    const pi = await fake.coord(r, "agents__spawn", { name: "pi1", harness: "pi", model: "deepseek-flash", workspace: "share", brief: brief([{ id: "c", text: "x", check: { kind: "file_exists", path: "x" } }]) });
    assert.equal(pi.code, "invalid", "file criteria need fork");
  });

  test("a helper's model is taken as OpenCode names it, and a model its machine does not have is refused with those it has", async () => {
    const r = await root();
    const named = await spawn(r, "opencodes-name", { model: "alethio/deepseek-flash" });
    assert.equal(named.ok, true, named.text);
    const start = await startChild((named.data as { session: SessionId }).session);
    assert.equal(start.model, "deepseek-flash");
    const unknown = await spawn(r, "unknown", { model: "deepseek-turbo" });
    assert.equal(unknown.code, "invalid", unknown.text);
    assert.match(unknown.text, /deepseek-turbo.*deepseek-flash/);
    const tree = await s.api(`/api/trees/${ulidOf(r)}`, { cookie: p.cookie });
    assert.deepEqual(tree.body.agents.map((a: { name: string }) => a.name), ["root", "opencodes-name"], "a refused spawn creates no helper");
  });

  const idle = (root: SessionId, name: string) =>
    until(`${name} idle`, async () => (await s.api(`/api/trees/${ulidOf(root)}`, { cookie: p.cookie })).body.agents.find((a: { name: string }) => a.name === name)?.state === "idle");

  test("a parent held in agents__wait gets a failed child's verdict in that reply", async () => {
    const r = await root();
    const child = ((await spawn(r, "f")).data as { session: SessionId }).session;
    await startChild(child);
    const held = fake.coord(r, "agents__wait", { agents: ["f"], timeout_ms: 20_000 });
    await fake.emit(child, [status("failed", { detail: "boom" })]);
    const w = await held;
    assert.match(w.text, /verdict failed[^\n]*\nf ended failed: boom\nresult:/);
  });

  test("an idle one-turn root is woken once when its child fails, not closed", async () => {
    const r = await root();
    const child = ((await spawn(r, "f")).data as { session: SessionId }).session;
    await startChild(child);
    await fake.emit(r, [result(1, "waiting"), status("idle", { turn: 1 })]);
    await idle(r, "root");
    await fake.emit(child, [status("failed", { detail: "boom" })]);
    const wake = await fake.job(r);
    fake.ack(wake);
    assert.ok(wake.body.kind === "prompt" && wake.body.text.includes("f ended failed: boom"), JSON.stringify(wake.body));
    await sleep(300);
    assert.deepEqual((await types(r)).filter((t) => t === "close_request"), []);
  });

  test("an idle mid-level agent is sent back once when its child fails, not escalated", async () => {
    const r = await root();
    const mid = ((await spawn(r, "mid")).data as { session: SessionId }).session;
    await startChild(mid);
    const leaf = ((await spawn(mid, "leaf")).data as { session: SessionId }).session;
    await startChild(leaf);
    await fake.emit(mid, [result(1, "waiting"), status("idle", { turn: 1 })]);
    await idle(r, "mid");
    await fake.emit(leaf, [status("failed", { detail: "boom" })]);
    const next = await fake.job(mid);
    fake.ack(next);
    assert.equal(next.body.kind, "prompt");
    await sleep(300);
    const log = await events(s, p, mid);
    assert.deepEqual(log.filter((e) => e.type === "validation").map((e) => e.payload.verdict), ["send_back"]);
    assert.equal(log.filter((e) => e.type === "close_request").length, 0);
  });

  test("a child that finishes while its parent's wake is not yet a turn is reported when that turn ends", async () => {
    const { r, kids } = await idleLead(["one", "two"]);
    await finish(kids[0]!, "done ONE");
    const first = await prompted(r);
    assert.ok(first.text.includes("done ONE"), first.text);
    await finish(kids[1]!, "done TWO");
    await refuseDuringTurn(r, first.job);
    await turn(r, 2);
    const next = await prompted(r);
    assert.deepEqual([next.turn, next.text.includes("done TWO")], [3, true], next.text);
  });

  test("a wake that is not yet a turn keeps a one-turn root open when its child's session ends", async () => {
    const { r, kids } = await idleLead(["solo"]);
    await finish(kids[0]!, "done SOLO");
    await prompted(r);
    await fake.emit(kids[0]!, [status("done")]);
    await sleep(300);
    assert.ok(!(await types(r)).includes("close_request"), "the root has not read the report yet");
    await turn(r, 2);
    assert.deepEqual((await fake.job(r)).body, { kind: "close", reason: "done" });
  });

  test("a send-back that is not yet a turn is not judged again", async () => {
    const r = await root();
    const c = ((await spawn(r, "back")).data as { session: SessionId }).session;
    await startChild(c);
    await fake.emit(c, [result(1, "not yet"), status("idle", { turn: 1 })]);
    const sendBack = await prompted(c);
    assert.equal((await fake.coord(r, "agents__ping", { agent: "back", note: "hurry" })).ok, true);
    await refuseDuringTurn(c, sendBack.job);
    const log = await events(s, p, c);
    assert.deepEqual([log.filter((e) => e.type === "validation" && e.payload.validator === "response").map((e) => e.payload.verdict), log.filter((e) => e.type === "close_request").length], [["send_back"], 0]);
  });

  test("a child's report that arrives beside the person's next message is delivered after that turn", async () => {
    const { r, kids } = await idleLead(["aside"], { conversation: true });
    // A cancelled child no longer holds the person up, and reports once its session ends.
    assert.equal((await fake.coord(r, "agents__cancel", { agent: "aside" })).ok, true);
    fake.ack(await fake.job(kids[0]!));
    const sent = await s.api(`/api/sessions/${ulidOf(r)}/messages`, { cookie: p.cookie, body: { client_request_id: `crq-${ulid()}`, text: "and also" } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const theirs = await prompted(r);
    assert.equal(theirs.text, "and also");
    await fake.emit(kids[0]!, [result(1, "done ASIDE"), status("cancelled")]);
    await until("the report", async () => (await events(s, p, r)).some((e) => e.type === "agent_message" && e.payload.direction === "in"));
    await sleep(500);
    const during = (await events(s, p, r)).filter((e) => e.type === "prompt" || (e.type === "error" && e.payload.where === "node.job"));
    assert.deepEqual(during.map((e) => e.payload.text ?? e.payload.message), ["lead the tree", "and also"], "no prompt is written or refused during the person's turn");
    assert.deepEqual(fake.frames.filter((f) => f.t === "job" && f.session === r && f.seq > theirs.job.seq), [], "none is sent either");
    await turn(r, 2);
    const wake = await prompted(r);
    assert.deepEqual([wake.turn, wake.text.includes("done ASIDE")], [3, true], wake.text);
  });

  test("a refused wake takes none of a conversation's turns", async () => {
    const { r, kids } = await idleLead(["spare"], { conversation: true, limits: { ...LIMITS, max_turns: 2 } });
    await finish(kids[0]!, "done SPARE");
    fake.ack(await fake.job(r), false);
    await until("the refusal is logged", async () => (await events(s, p, r)).some((e) => e.type === "error" && e.payload.where === "node.job"));
    await fake.emit(kids[0]!, [status("done")]);
    await until("the child ended", async () => (await s.api(`/api/trees/${ulidOf(r)}`, { cookie: p.cookie })).body.agents[1].state === "done");
    const turnsShown = async () => ((await s.api("/api/sessions", { cookie: p.cookie })).body as { session: string; conversation: { turn: number } }[]).find((x) => x.session === r)!.conversation.turn;
    await until("the list shows the one turn that ran", async () => (await turnsShown()) === 1);
    const sent = await s.api(`/api/sessions/${ulidOf(r)}/messages`, { cookie: p.cookie, body: { client_request_id: `crq-${ulid()}`, text: "go on" } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal((await prompted(r)).turn, 2);
  });

  test("a report in a refused wake reaches the parent after the person's next turn", async () => {
    const { r, kids } = await idleLead(["lost"], { conversation: true });
    await finish(kids[0]!, "done LOST");
    fake.ack(await fake.job(r), false);
    await until("the refusal is logged", async () => (await events(s, p, r)).some((e) => e.type === "error" && e.payload.where === "node.job"));
    await fake.emit(kids[0]!, [status("done")]);
    await until("the child ended", async () => (await s.api(`/api/trees/${ulidOf(r)}`, { cookie: p.cookie })).body.agents[1].state === "done");
    const sent = await s.api(`/api/sessions/${ulidOf(r)}/messages`, { cookie: p.cookie, body: { client_request_id: `crq-${ulid()}`, text: "go on" } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal((await prompted(r)).turn, 2);
    await turn(r, 2);
    const wake = await prompted(r);
    assert.deepEqual([wake.turn, wake.text.includes("done LOST")], [3, true], wake.text);
  });

  for (const dimension of ["tokens", "nanousd"] as const) {
    test(`a refused first request reports its ${dimension} cap even before any spend`, async () => {
      const r = await root("one small request", { ...LIMITS, budget: { tokens: 4_000_000, nanousd: 10_000_000, wall_ms: 3_600_000 } });
      const call = modelCall(0);
      await fake.emit(r, [{ ...call, payload: { ...call.payload, outcome: "rejected_budget", cost: null, tokens: null, error: `session_budget_reached_${dimension}` } }]);
      const notice = await until("the refused request's budget notice", async () => (await events(s, p, r)).find((e) => e.type === "swarm" && e.payload.kind === "limit"));
      assert.equal(notice.payload.limit, dimension);
      assert.equal(notice.payload.spent, 0);
      assert.equal(notice.payload.cap, dimension === "tokens" ? 4_000_000 : 10_000_000);
      const close = await fake.job(r);
      fake.ack(close);
      assert.equal(close.body.kind === "close" && close.body.reason, "limit");
    });
  }
});
