// Offline queue and move (docs/M4-PLAN.md §1.6) on real workerd: sessions for an offline node
// queue; with `on_offline: move` a session that never had a job on any link and whose workspace
// is the repo remote moves to another capable node after `move_after_ms`; the others wait, and
// the returning node gets every session except the moved one.
import type { NodeCapabilities, NodeId, SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { AGENT_CAPABILITIES, FakeNode } from "../dev/fake-node.ts";
import { claimNode, events, paired, sleep, stack, until, type Paired, type Stack } from "./lib.ts";

const MOVE_MS = 10_000;
const CAPS: NodeCapabilities = {
  ...AGENT_CAPABILITIES,
  workspaces: [
    { provider: "git-worktree", ready: true, detail: null },
    { provider: "repo", ready: true, detail: null },
  ],
};
const REMOTE = { provider: "remote", repo: "app", base: "refs/heads/main" };

describe("offline queue and move", () => {
  let s: Stack;
  let p: Paired;
  let n2: { node: NodeId; token: string };
  let n3: FakeNode;
  let back: FakeNode;
  const sessions: Record<"sent" | "wait" | "move" | "bound", SessionId> = {} as never;

  async function enroll(name: string): Promise<{ node: NodeId; token: string }> {
    const code = await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } });
    const n = await claimNode(s, code.body.code, name);
    assert.equal(n.res.status, 200, JSON.stringify(n.res.body));
    return { node: n.node as NodeId, token: n.token };
  }

  async function create(body: Record<string, unknown>): Promise<SessionId> {
    const r = await s.api("/api/sessions", {
      cookie: p.cookie,
      body: { client_request_id: `crq-${Math.random()}`, prompt: "work", harness: "codex", model: "deepseek-flash", node: n2.node, nodes: "any", repo: REMOTE, ...body },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.session;
  }

  const online = async (n: NodeId) => (await s.api("/api/nodes", { cookie: p.cookie })).body.find((x: { node: string }) => x.node === n)?.online;
  const nodeOf = async (session: SessionId) => (await s.api("/api/sessions", { cookie: p.cookie })).body.find((x: { session: string }) => x.session === session)?.node;
  const placements = async (session: SessionId) => (await events(s, p, session)).filter((e) => e.type === "placement");

  before(async () => {
    s = await stack();
    p = await paired(s);
    n2 = await enroll("n2");
    const third = await enroll("n3");
    const first = await FakeNode.connect(s.url, n2.token, n2.node);
    await first.hello("n2", CAPS);
    n3 = await FakeNode.connect(s.url, third.token, third.node);
    await n3.hello("n3", CAPS);
    sessions.sent = await create({ on_offline: "move", move_after_ms: MOVE_MS });
    await first.job(sessions.sent);
    first.close();
    await first.closed;
    await until("n2 offline", async () => (await online(n2.node)) === false);
    sessions.wait = await create({ on_offline: "wait" });
    sessions.move = await create({ on_offline: "move", move_after_ms: MOVE_MS });
    sessions.bound = await create({ on_offline: "move", move_after_ms: MOVE_MS, repo: { provider: "node_local", node: n2.node, name: "scratch" } });
  });

  after(async () => {
    n3?.close();
    back?.close();
    await s?.stop();
  });

  test("offline: move after move_after_ms re-places and writes moved_offline", async () => {
    const job = await n3.job(sessions.move, MOVE_MS + 15_000);
    n3.ack(job);
    assert.deepEqual((job.body as { repo: unknown }).repo, REMOTE);
    const [placement] = await placements(sessions.move);
    assert.deepEqual([placement.payload.node, placement.payload.previous, placement.payload.reason], [n3.node, n2.node, "moved_offline"]);
    assert.equal(placement.payload.candidates.find((c: { node: string }) => c.node === n2.node).why, "offline");
    await until("the summary names the new node", async () => (await nodeOf(sessions.move)) === n3.node);
  });

  test("offline: the tree follows the move, so the new node may lease its budget", async () => {
    const granted = n3.next((f) => f.t === "budget_grant", 5_000);
    const want = { tokens: 0, nanousd: 1_000 };
    n3.send({ t: "budget_lease", root: sessions.move, want, held: { tokens: 0, nanousd: 0 }, spent: { tokens: 0, nanousd: 0 } });
    await granted;
  });

  test("offline: a node-bound workspace never moves", async () => {
    await sleep(2_000);
    assert.equal(await nodeOf(sessions.bound), n2.node);
    assert.deepEqual(await placements(sessions.bound), []);
  });

  test("offline: a start job already sent never moves", async () => {
    assert.equal(await nodeOf(sessions.sent), n2.node);
    assert.deepEqual(await placements(sessions.sent), []);
  });

  test("offline: session for an offline node stays queued and starts on reconnect", async () => {
    const list = (await s.api("/api/sessions", { cookie: p.cookie })).body as { session: string; state: string }[];
    assert.equal(list.find((x) => x.session === sessions.wait)?.state, "queued");
    back = await FakeNode.connect(s.url, n2.token, n2.node);
    await back.hello("n2", CAPS);
    for (const session of [sessions.wait, sessions.sent, sessions.bound]) {
      const job = await back.job(session);
      back.ack(job);
      assert.equal(job.body.kind, "start_session");
      await back.emit(session, [{ type: "status", payload: { state: "starting" } }]);
    }
    await until("the waiting session started", async () => (await s.api("/api/sessions", { cookie: p.cookie })).body.find((x: { session: string }) => x.session === sessions.wait)?.state === "starting");
  });

  test("offline: the returning node never receives a moved session", async () => {
    await sleep(1_500);
    assert.equal(back.frames.some((f) => f.t === "job" && f.session === sessions.move), false);
  });
});
