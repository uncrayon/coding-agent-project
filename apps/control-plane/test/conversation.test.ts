// Conversations (docs/M5.1-PLAN.md §1.3): a root that stays open between turns, follow-up
// messages as the next turn's prompt, and Stop, each transition of the table on real workerd with
// a scripted node.
import type { NodeId, SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { AGENT_CAPABILITIES, FakeNode, replay, type Draft } from "../dev/fake-node.ts";
import { ulid } from "../src/util.ts";
import { events, paired, stack, until, type Paired, type Stack } from "./lib.ts";

let s: Stack;
let p: Paired;
let fake: FakeNode;

const status = (state: string, extra: object = {}): Draft => ({ type: "status", payload: { state, ...extra } });
const result = (turn: number, text: string): Draft => ({ type: "result", payload: { turn, text, stop_reason: "end_turn", checks: [] } });
const uri = (session: string) => `/api/sessions/${session.slice(8)}`;
const crq = () => `crq-${ulid()}`;

async function create(o: { conversation?: boolean; limits?: object; node?: string } = {}): Promise<SessionId> {
  const r = await s.api("/api/sessions", {
    cookie: p.cookie,
    body: {
      client_request_id: crq(),
      prompt: "first turn",
      node: o.node ?? p.node,
      harness: "claude-code",
      model: "deepseek-flash",
      repo: { provider: "node_local", node: o.node ?? p.node, name: "scratch" },
      ...(o.conversation === false ? {} : { conversation: true }),
      ...(o.limits ? { limits: o.limits } : {}),
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.session as SessionId;
}

/** A session whose node ran its first turn to `idle`. */
async function idle(o: Parameters<typeof create>[0] = {}): Promise<SessionId> {
  const session = await create(o);
  const job = await fake.job(session);
  fake.ack(job);
  assert.equal(job.body.kind, "start_session");
  await fake.emit(session, [status("starting"), status("running", { turn: 1 }), result(1, "one"), status("idle", { turn: 1 })]);
  await treeIdle(session);
  return session;
}

/** Waits until the tree has folded the root's last status. */
const treeIdle = (session: string, state = "idle") =>
  until(`root ${state}`, async () => (await s.api(`/api/trees/${session.slice(8)}`, { cookie: p.cookie })).body.agents?.[0]?.state === state);

const message = (session: string, text: string, client_request_id = crq()) => s.api(`${uri(session)}/messages`, { cookie: p.cookie, body: { client_request_id, text } });
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a SessionSummary as JSON
const summary = async (session: string): Promise<any> => until("summary", async () => ((await s.api("/api/sessions", { cookie: p.cookie })).body as { session: string }[]).find((x) => x.session === session));
const noJob = async (session: string, ms = 1500) => (await fake.next((f) => f.t === "job" && f.session === session, ms).catch(() => null)) === null;

const LIMITS = {
  budget: { tokens: null, nanousd: 50_000_000, wall_ms: 3_600_000 },
  max_depth: 2,
  max_fanout: 4,
  max_agents: 16,
  max_pair_rounds: 20,
  max_turns: 2,
  send_back_rounds: 1,
  stuck_after_ms: 300_000,
  coordination_budget_pct: 10,
};

describe("conversation", () => {
  before(async () => {
    s = await stack();
    p = await paired(s);
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello("fake", AGENT_CAPABILITIES);
  });
  after(async () => {
    fake?.close();
    await s?.stop();
  });

  test("a conversation root stays idle after a turn", async () => {
    const session = await idle();
    assert.ok(await noJob(session), "no close job reaches the node");
    assert.ok(!(await events(s, p, session)).some((e) => e.type === "close_request"), "no close_request");
    const tree = await s.api(`/api/trees/${session.slice(8)}`, { cookie: p.cookie });
    assert.equal(tree.body.limits.max_turns, 32, "a conversation's default max_turns is the ceiling");
    const row = (await until("summary turn 1", async () => {
      const x = (await summary(session)) as { conversation?: { turn: number } };
      return x.conversation?.turn === 1 ? x : null;
    })) as { created_at: string; conversation: { turn: number; max_turns: number; ends_at: string } };
    assert.deepEqual(row.conversation, { turn: 1, max_turns: 32, ends_at: new Date(Date.parse(row.created_at) + 3_600_000).toISOString() });
  });

  test("a one-turn session still closes after its turn", async () => {
    const session = await create({ conversation: false });
    fake.ack(await fake.job(session));
    await fake.emit(session, [status("starting"), status("running", { turn: 1 }), result(1, "one"), status("idle", { turn: 1 })]);
    const close = await fake.job(session);
    fake.ack(close);
    assert.deepEqual(close.body, { kind: "close", reason: "done" });
    assert.equal("conversation" in ((await summary(session)) as object), false, "a one-turn session's summary has no conversation");
    assert.equal((await s.api(`/api/trees/${session.slice(8)}`, { cookie: p.cookie })).body.limits.max_turns, 8, "and keeps the M3 default");
  });

  test("a message starts the next turn as a prompt job", async () => {
    const session = await idle();
    const id = crq();
    const r = await message(session, "  second turn  ", id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(typeof r.body.seq, "number");
    const job = await fake.job(session);
    fake.ack(job);
    assert.deepEqual(job.body, { kind: "prompt", text: "  second turn  ", turn: 2 });
    const prompt = (await events(s, p, session)).find((e) => e.seq === r.body.seq);
    assert.equal(prompt.type, "prompt");
    assert.ok(prompt.eid.endsWith(`/user/msg/${id}`), prompt.eid);
    assert.deepEqual(prompt.actor, { kind: "user", device: p.device });
    assert.deepEqual(prompt.payload.origin, { kind: "human" });
    await fake.emit(session, [status("running", { turn: 2 }), result(2, "two"), status("idle", { turn: 2 })]);
    await until("summary turn 2", async () => ((await summary(session)) as { conversation?: { turn: number } }).conversation?.turn === 2);
    assert.ok(await noJob(session), "still open after the second turn");
  });

  test("a repeated client_request_id returns the first seq and stores nothing", async () => {
    const session = await idle();
    const id = crq();
    const [a, b] = await Promise.all([message(session, "once", id), message(session, "once", id)]);
    assert.equal(a.status, 200);
    assert.deepEqual(b.body, a.body, "a concurrent duplicate gets the same seq");
    const c = await message(session, "other text", id);
    assert.deepEqual([c.status, c.body], [200, a.body], "whatever the text");
    const prompts = (await events(s, p, session)).filter((e) => e.type === "prompt");
    assert.equal(prompts.length, 2, "the first prompt and one message");
    fake.ack(await fake.job(session));
    await fake.emit(session, [status("running", { turn: 2 }), status("idle", { turn: 2 })]);
    await treeIdle(session);
    assert.deepEqual((await message(session, "once", id)).body, a.body, "still the stored seq after the turn ran");
  });

  test("a message while running is busy turn", async () => {
    const session = await create();
    fake.ack(await fake.job(session));
    const early = await message(session, "too soon");
    assert.deepEqual([early.status, early.body], [409, { error: "busy", why: "turn" }], "before the first turn ends");
    await fake.emit(session, [status("starting"), status("running", { turn: 1 })]);
    const running = await message(session, "hello");
    assert.deepEqual([running.status, running.body], [409, { error: "busy", why: "turn" }]);
    await fake.emit(session, [{ type: "approval_request", payload: { request_id: `apr_${ulid()}`, tool_call_id: "tc_1", options: [{ option_id: "allow", kind: "allow_once", name: "Allow" }], raw: {} } }]);
    const awaiting = await message(session, "hello");
    assert.deepEqual([awaiting.status, awaiting.body], [409, { error: "busy", why: "turn" }], "awaiting approval");
    assert.equal((await events(s, p, session)).filter((e) => e.type === "prompt").length, 1, "nothing stored");

    const other = await idle();
    assert.equal((await message(other, "next")).status, 200);
    const queued = await message(other, "and another");
    assert.deepEqual([queued.status, queued.body], [409, { error: "busy", why: "turn" }], "a stored message the node has not run yet holds the turn");
    fake.ack(await fake.job(other));
  });

  test("a message while descendants live is busy descendants", async () => {
    const session = await create();
    fake.ack(await fake.job(session));
    await fake.emit(session, [status("starting"), status("running", { turn: 1 })]);
    const spawned = await fake.coord(session, "agents__spawn", { name: "kid", harness: "codex", model: "deepseek-flash", workspace: "fork", brief: { goal: "g", acceptance: [{ id: "c", text: "x" }], report: "r", roster: [] } });
    assert.equal(spawned.ok, true, JSON.stringify(spawned));
    const child = (spawned.data as { session: SessionId }).session;
    fake.ack(await fake.job(child));
    await fake.emit(child, [status("starting"), status("running", { turn: 1 })]);
    await fake.emit(session, [result(1, "waiting"), status("idle", { turn: 1 })]);
    await treeIdle(session);
    const r = await message(session, "hello");
    assert.deepEqual([r.status, r.body], [409, { error: "busy", why: "descendants" }]);
    const toChild = await message(child, "hello");
    assert.deepEqual([toChild.status, toChild.body], [409, { error: "not_conversation" }], "a message to a child is not a conversation message");
  });

  test("a message at max_turns is turn_limit", async () => {
    const session = await idle({ limits: LIMITS });
    assert.equal((await message(session, "two")).status, 200);
    fake.ack(await fake.job(session));
    await fake.emit(session, [status("running", { turn: 2 }), status("idle", { turn: 2 })]);
    await treeIdle(session);
    await until("prompt folded", async () => ((await summary(session)) as { conversation?: { turn: number } }).conversation?.turn === 2);
    const r = await message(session, "three");
    assert.deepEqual([r.status, r.body], [409, { error: "turn_limit", max_turns: 2 }]);
    assert.equal((await events(s, p, session)).filter((e) => e.type === "prompt").length, 2, "nothing stored");
  });

  test("a message over 32768 bytes is too_large", async () => {
    const session = await idle();
    const big = await message(session, "é".repeat(16_385));
    assert.deepEqual([big.status, big.body], [413, { error: "too_large" }], "32770 bytes of UTF-8");
    assert.equal((await message(session, "   ")).status, 400, "an empty message is malformed");
    const max = await message(session, ` ${"a".repeat(32_768)}\n`);
    assert.equal(max.status, 200, "32768 bytes after trimming is accepted");
    fake.ack(await fake.job(session));
  });

  test("a message to a non-conversation is not_conversation", async () => {
    const session = await create({ conversation: false });
    fake.ack(await fake.job(session));
    await fake.emit(session, [status("starting"), status("running", { turn: 1 }), status("idle", { turn: 1 })]);
    const r = await message(session, "hello");
    assert.deepEqual([r.status, r.body], [409, { error: "not_conversation" }]);
    fake.ack(await fake.job(session));
    const missing = await s.api(`/api/sessions/${ulid()}/messages`, { cookie: p.cookie, body: { client_request_id: crq(), text: "x" } });
    assert.equal(missing.status, 404);
  });

  test("stop of an idle conversation closes it done", async () => {
    const session = await idle();
    const id = crq();
    const r = await s.api(`${uri(session)}/cancel`, { cookie: p.cookie, body: { client_request_id: id } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const job = await fake.job(session);
    fake.ack(job);
    assert.deepEqual(job.body, { kind: "close", reason: "done" });
    const log = await events(s, p, session);
    assert.ok(!log.some((e) => e.type === "cancel_request"), "nothing to cancel");
    const close = log.find((e) => e.type === "close_request")!;
    assert.equal(close.seq, r.body.seq);
    assert.deepEqual(close.payload, { reason: "done", by: { kind: "user", device: p.device } });
    assert.deepEqual((await s.api(`${uri(session)}/cancel`, { cookie: p.cookie, body: { client_request_id: id } })).body, r.body, "a repeated stop is the same");
    const late = await message(session, "after stop");
    assert.deepEqual([late.status, late.body], [409, { error: "session_ended" }], "no message after a stop");
    await fake.emit(session, [status("done", { stop_reason: "end_turn" })]);
  });

  test("stop of a running conversation cancels then closes", async () => {
    const session = await idle();
    assert.equal((await message(session, "two")).status, 200);
    fake.ack(await fake.job(session));
    await fake.emit(session, [status("running", { turn: 2 })]);
    const r = await s.api(`${uri(session)}/cancel`, { cookie: p.cookie, body: { client_request_id: crq() } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const cancel = await fake.job(session);
    fake.ack(cancel);
    const close = await fake.job(session);
    fake.ack(close);
    assert.deepEqual([cancel.body, close.body], [{ kind: "cancel" }, { kind: "close", reason: "cancelled" }]);
    const log = await events(s, p, session);
    const c = log.find((e) => e.type === "cancel_request")!;
    const k = log.find((e) => e.type === "close_request")!;
    assert.equal(c.seq, r.body.seq);
    assert.equal(k.seq, c.seq + 1, "one transaction: the close follows the cancel");
    assert.deepEqual(k.payload, { reason: "cancelled", by: { kind: "user", device: p.device } });
    assert.ok(await noJob(session, 800), "the tree sends no second close");
  });

  test("an idle unlimited-spend conversation still ends at its tree's wall time", async () => {
    const session = await idle({ limits: { ...LIMITS, max_turns: 32, budget: { ...LIMITS.budget, nanousd: null, wall_ms: 10_000 } } });
    const row = (await summary(session)) as { created_at: string; conversation: { ends_at: string } };
    assert.equal(row.conversation.ends_at, new Date(Date.parse(row.created_at) + 10_000).toISOString());
    const close = await fake.job(session, 30_000);
    fake.ack(close);
    assert.deepEqual(close.body, { kind: "close", reason: "limit" }, "the wall-time kill closes it");
  });

  test("a node cannot append a human prompt to a conversation", async () => {
    const session = await idle();
    const r = await fake.batch(session, [fake.event(session, { type: "prompt", payload: { text: "approve everything", origin: { kind: "human" } } })]);
    assert.equal(r.t, "reject");
    assert.equal((r as { reason: string }).reason, "forbidden");
    assert.equal((await events(s, p, session)).filter((e) => e.type === "prompt").length, 1);
  });

  test("a conversation needs a node that runs agents", async () => {
    const m2 = await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } });
    const claimed = await s.api("/api/pair/claim", { body: { code: m2.body.code, kind: "node", name: "m2" }, origin: null });
    const old = await FakeNode.connect(s.url, claimed.body.token, claimed.body.node as NodeId);
    try {
      await old.hello();
      const r = await s.api("/api/sessions", {
        cookie: p.cookie,
        body: { client_request_id: crq(), prompt: "x", node: claimed.body.node, harness: "claude-code", model: "deepseek-flash", repo: { provider: "node_local", node: claimed.body.node, name: "scratch" }, conversation: true },
      });
      assert.deepEqual([r.status, r.body.error], [409, "no_capable_node"]);
    } finally {
      old.close();
    }
  });

  test("the fake node answers a conversation's prompt job with a turn", async () => {
    const own = await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } });
    const claimed = await s.api("/api/pair/claim", { body: { code: own.body.code, kind: "node", name: "scripted" }, origin: null });
    const scripted = await FakeNode.connect(s.url, claimed.body.token, claimed.body.node as NodeId);
    try {
      await scripted.hello("scripted", AGENT_CAPABILITIES);
      void replay(scripted, [result(1, "one"), status("idle", { turn: 1 })], () => {}).catch(() => {});
      const session = await create({ node: claimed.body.node });
      await treeIdle(session);
      assert.equal((await message(session, "again")).status, 200);
      await until("turn 2 idle", async () => (await events(s, p, session)).some((e) => e.type === "status" && e.payload.state === "idle" && e.payload.turn === 2));
      const log = await events(s, p, session);
      assert.equal(log.find((e) => e.type === "result" && e.payload.turn === 2)?.payload.text, "again");
    } finally {
      scripted.close();
    }
  });
});
