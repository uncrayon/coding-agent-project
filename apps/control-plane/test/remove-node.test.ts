// Remove machine (docs/REMOTE-MACHINES-PLAN.md §1.4) on real workerd: the token and the link end at
// once, every live session there fails, the agents above are told why, and nothing it sends later
// is taken.
import { parseApi, type ForkRef, type NodeId, type NodeView, type SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { AGENT_CAPABILITIES, FakeNode, type Draft } from "../dev/fake-node.ts";
import { claimDevice, claimNode, sleep, stack } from "./lib.ts";
import { call, deployment, until, type Deployment } from "./repl-stack.ts";

const CAPS = {
  ...AGENT_CAPABILITIES,
  workspaces: [
    { provider: "git-worktree" as const, ready: true, detail: null },
    { provider: "repo" as const, ready: true, detail: null },
  ],
};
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
const COMMIT = "89abcdef0123456789abcdef0123456789abcdef";
const FORK = { repo: "app", base: BASE } as ForkRef;
const REMOTE = { provider: "remote", repo: "app", base: "refs/heads/main" };
const REMOVED = "its machine was removed from Alethio";

const ulidOf = (x: string) => x.slice(x.indexOf(":") + 1);
const status = (state: string, extra: object = {}): Draft => ({ type: "status", payload: { state, ...extra } });
const answer = (text: string): Draft => ({ type: "result", payload: { turn: 1, text, stop_reason: "end_turn", checks: [] } });
const spawnArgs = (name: string, node: string) => ({ name, harness: "codex", model: "deepseek-flash", workspace: "fork", node, brief: { goal: "do it", acceptance: [{ id: "c1", text: "done" }], report: "one line" } });

interface Machine {
  name: string;
  node: NodeId;
  token: string;
  fake: FakeNode;
}

describe("remove machine", () => {
  let d: Deployment;
  let cookie = "";
  let home: Machine;
  const fakes: FakeNode[] = [];
  let count = 0;

  async function api(path: string, o: { method?: string; body?: unknown; as?: string } = {}): Promise<{ status: number; body: any }> {
    const method = o.method ?? (o.body === undefined ? "GET" : "POST");
    const r = await fetch(`${d.url}${path}`, {
      method,
      headers: { cookie: o.as ?? cookie, ...(method === "GET" ? {} : { origin: d.url }), ...(o.body === undefined ? {} : { "content-type": "application/json" }) },
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  }

  const claim = async (code: string, name: string) => {
    const r = await fetch(`${d.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, kind: "node", name }) });
    assert.equal(r.status, 200, await r.clone().text());
    return (await r.json()) as { node: NodeId; token: string };
  };
  const mint = async () => (await api("/api/pair/codes", { body: { kind: "node" } })).body.code as string;

  async function connect(n: { node: NodeId; token: string; name: string }): Promise<FakeNode> {
    const fake = await FakeNode.connect(d.url, n.token, n.node);
    await fake.hello(n.name, CAPS);
    fakes.push(fake);
    return fake;
  }

  /** A newly enrolled, connected machine; each test removes its own. */
  async function machine(prefix: string): Promise<Machine> {
    const name = `${prefix}-${++count}`;
    const n = { name, ...(await claim(await mint(), name)) };
    return { ...n, fake: await connect(n) };
  }

  const remove = async (node: string) => {
    const r = await api(`/api/nodes/${ulidOf(node)}`, { method: "DELETE" });
    assert.equal(r.status, 204, JSON.stringify(r.body));
  };

  async function create(body: Record<string, unknown>): Promise<SessionId> {
    const r = await api("/api/sessions", { body: { client_request_id: `crq-${Math.random()}`, prompt: "work", harness: "codex", model: "deepseek-flash", limits: LIMITS, approval_floor: "none", nodes: "any", repo: REMOTE, ...body } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.session;
  }

  async function started(on: Machine, session: SessionId): Promise<void> {
    on.fake.ack(await on.fake.job(session));
    await on.fake.emit(session, [status("starting"), status("running", { turn: 1 })]);
  }

  /** A root running on `on`. */
  async function lead(on: Machine = home): Promise<SessionId> {
    const r = await create({ node: on.node });
    await started(on, r);
    return r;
  }

  /** A child of `parent` (which runs on `from`) running on `on`. */
  async function child(from: Machine, parent: SessionId, name: string, on: Machine): Promise<SessionId> {
    const reply = await from.fake.coord(parent, "agents__spawn", spawnArgs(name, on.name), undefined, 30_000, FORK);
    assert.equal(reply.ok, true, reply.text);
    const session = (reply.data as { session: SessionId }).session;
    await started(on, session);
    return session;
  }

  /** The child answers and idles; the close job shows SwarmDO has given its verdict. */
  async function accepted(on: Machine, session: SessionId): Promise<void> {
    await on.fake.emit(session, [answer("KDONE"), status("idle", { turn: 1 })]);
    on.fake.ack(await on.fake.job(session));
  }

  const checkpoint = (on: Machine, session: SessionId): Draft => {
    const branch = `alethio/${ulidOf(session)}`;
    return {
      type: "workspace",
      payload: {
        op: "checkpoint",
        node: on.node,
        repo: { provider: "remote", repo: "app", base: BASE },
        branch,
        commit: COMMIT,
        parent: BASE,
        files_changed: 1,
        agent_commits: 0,
        trailers: { agent_session: session, causation_id: "cp/x", harness: "codex", model: "deepseek-flash" },
        pushed: { repo: "app", ref: `refs/heads/${branch}`, commit: COMMIT },
      },
    };
  };

  const events = async (session: SessionId): Promise<any[]> => (await api(`/api/sessions/${ulidOf(session)}/events?after=0`)).body.events;
  const summary = async (session: SessionId) => (await api("/api/sessions")).body.find((x: { session: string }) => x.session === session);
  const agents = async (root: SessionId): Promise<any[]> => (await api(`/api/trees/${ulidOf(root)}`)).body.agents;
  const endOf = (session: SessionId) =>
    until(`${session} to end`, async () => (await events(session)).find((e) => e.type === "status" && ["done", "failed", "cancelled"].includes(e.payload.state))?.payload as { state: string; detail?: string } | undefined);
  const closes = async (session: SessionId) => (await events(session)).filter((e) => e.type === "close_request").length;
  const wait = (root: SessionId, name: string) => home.fake.coord(root, "agents__wait", { agents: [name], timeout_ms: 20_000 });
  const git = async (token: string, session: SessionId) => (await fetch(`${d.url}/git/app/a/${ulidOf(session)}/info/refs?service=git-receive-pack`, { headers: { authorization: `Bearer ${token}` } })).status;
  const views = async (): Promise<NodeView[]> => {
    const r = await api("/api/nodes");
    const parsed = parseApi("node_view_list", JSON.stringify(r.body));
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return parsed.value;
  };

  before(async () => {
    d = await deployment("local", 1);
    const phone = await fetch(`${d.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: d.url }, body: JSON.stringify({ code: d.codes.device, kind: "device", name: "phone" }) });
    cookie = phone.headers.get("set-cookie")!.split(";")[0]!;
    const n = { name: "home", ...(await claim(d.codes.node, "home")) };
    home = { ...n, fake: await connect(n) };
  });
  after(async () => {
    for (const f of fakes) f.close();
    await d?.stop();
  });

  test("the token is refused at once, the link closes, the machine leaves the list and its name is free", async () => {
    const m = await machine("gone");
    const session = await lead(m);
    assert.equal(await git(m.token, session), 200);
    await remove(m.node);
    assert.equal((await m.fake.closed).code, 4001);
    assert.equal(await git(m.token, session), 401);
    const again = await FakeNode.connect(d.url, m.token, m.node);
    assert.equal((await again.closed).code, 4001);
    assert.equal((await views()).some((v) => v.node === m.node), false);
    assert.notEqual((await claim(await mint(), m.name)).node, m.node);
    await remove(m.node);
    const unknown = await api("/api/nodes/01JB4TWKCRQRP9P82N4BENY100", { method: "DELETE" });
    assert.deepEqual([unknown.status, unknown.body.error], [404, "not_found"]);
  });

  test("a connect that was authenticated just before the removal is closed", async () => {
    const m = await machine("racing");
    // The device row still admits the token, as it did for that connect.
    await call(d, "NodeDO", m.node, "revoke", []);
    const late = await FakeNode.connect(d.url, m.token, m.node);
    fakes.push(late);
    assert.equal((await Promise.race([late.closed, sleep(3_000).then(() => ({ code: 0 }))])).code, 4001);
  });

  test("a removed machine never gets the start job of a session that was queued for it", async () => {
    const m = await machine("queued");
    m.fake.close();
    const waiting = await create({ node: m.node });
    const moving = await create({ node: m.node, on_offline: "move", move_after_ms: 60_000 });
    await remove(m.node);
    for (const s of [waiting, moving]) {
      assert.deepEqual(await endOf(s), { state: "failed", detail: "node_removed" });
      assert.equal((await events(s)).filter((e) => e.type === "placement").length, 0, "it was not moved");
      assert.deepEqual((await call(d, "SessionDO", s, "nextCommand", [0, [], m.node])).result, null);
    }
  });

  test("a move under way when the session is ended writes nothing", async () => {
    const m = await machine("moving");
    m.fake.close();
    const s = await create({ node: m.node, on_offline: "move", move_after_ms: 60_000 });
    const overdue = "INSERT INTO meta(key, value) VALUES ('placed_at', '0') ON CONFLICT(key) DO UPDATE SET value = excluded.value";
    const r = await call(d, "SessionDO", s, "__interleave", ["moveIfOffline", [], "nodeRemoved", [m.node], [overdue]]);
    assert.equal(r.error, null);
    assert.equal((await events(s)).filter((e) => e.type === "placement").length, 0);
    await until("the summary", async () => (await summary(s))?.state === "failed");
    assert.equal((await summary(s)).node, m.node);
  });

  test("events that arrive after the session was ended for the removal are refused", async () => {
    const m = await machine("late");
    const root = await lead();
    const kid = await child(home, root, "kid", m);
    const late = m.fake.event(kid, status("running", { turn: 1 }));
    await remove(m.node);
    await endOf(kid);
    const r = await call(d, "SessionDO", kid, "append", [m.node, [late]]);
    assert.deepEqual(r.result, { ok: false, reject: { reason: "forbidden", eid: null } });
    await sleep(300);
    assert.equal((await agents(root)).find((a) => a.name === "kid").state, "failed");
  });

  test("a batch queued behind another when the machine is removed never reaches its session", async () => {
    const m = await machine("queued-batch");
    const session = await lead(m);
    await call(d, "SessionDO", session, "__holdAppend", []);
    const chunk = (text: string): Draft => ({ type: "message_chunk", payload: { channel: "answer", text, parts: 1, meta: [null] } });
    m.fake.send({ t: "events", session, events: [m.fake.event(session, chunk("first"))] });
    m.fake.send({ t: "events", session, events: [m.fake.event(session, chunk("second"))] });
    await until("the first batch held", async () => (await call(d, "SessionDO", session, "__appends", [])).result === 1);
    await sleep(300);
    // Only the link is revoked: the session is not ended, so nothing else would refuse the batch.
    await call(d, "NodeDO", m.node, "revoke", []);
    await call(d, "SessionDO", session, "__releaseAppend", []);
    await sleep(500);
    assert.deepEqual((await events(session)).filter((e) => e.type === "message_chunk").map((e) => e.payload.text), ["first"]);
    assert.equal((await call(d, "SessionDO", session, "__appends", [])).result, 1);
  });

  test("a session ended for the removal is not ended again by a stop that was already under way", async () => {
    const m = await machine("removed-first");
    m.fake.close();
    const s = await create({ node: m.node });
    const r = await call(d, "SessionDO", s, "__interleave", ["nodeRemoved", [m.node], "endUnstarted", ["cancelled", "stopped"]]);
    assert.equal(r.error, null);
    assert.equal(r.result[1], false);
    assert.deepEqual((await events(s)).filter((e) => e.type === "status" && ["done", "failed", "cancelled"].includes(e.payload.state)).map((e) => e.payload.detail), ["node_removed"]);
  });

  test("a session its machine finishes while it is being ended gets no second terminal status", async () => {
    const m = await machine("finishing");
    const root = await lead();
    const kid = await child(home, root, "kid", m);
    await accepted(m, kid);
    const r = await call(d, "SessionDO", kid, "__interleave", ["append", [m.node, [m.fake.event(kid, status("done"))]], "nodeRemoved", [m.node]]);
    assert.equal(r.error, null);
    assert.deepEqual((await events(kid)).filter((e) => e.type === "status" && ["done", "failed", "cancelled"].includes(e.payload.state)).map((e) => e.payload.state), ["done"]);
  });

  test("a session ended for the removal while its stop is under way is not ended twice", async () => {
    const m = await machine("stopping");
    m.fake.close();
    const s = await create({ node: m.node });
    const r = await call(d, "SessionDO", s, "__interleave", ["endUnstarted", ["cancelled", "stopped"], "nodeRemoved", [m.node]]);
    assert.equal(r.error, null);
    assert.equal((await events(s)).filter((e) => e.type === "status" && ["done", "failed", "cancelled"].includes(e.payload.state)).length, 1);
  });

  test("a removal whose link could not be closed still ends the sessions, and the close is retried", async () => {
    const busy = await machine("stuck");
    const session = await lead(busy);
    const bare = await machine("stuck-bare");
    for (const m of [busy, bare]) {
      await call(d, "NodeDO", m.node, "__failRevoke", []);
      await remove(m.node);
    }
    assert.deepEqual(await endOf(session), { state: "failed", detail: "node_removed" });
    for (const m of [busy, bare]) assert.equal((await Promise.race([m.fake.closed, sleep(10_000).then(() => ({ code: 0 }))])).code, 4001);
  });

  test("a parent held in agents__wait is told a working child's machine was removed", async () => {
    const m = await machine("working");
    const root = await lead();
    const kid = await child(home, root, "kid", m);
    const held = wait(root, "kid");
    await sleep(300);
    await remove(m.node);
    const w = await held;
    assert.match(w.text, /kid \(codex, failed, [^\n]*\): verdict failed after 0 send-back\(s\)\nwork not returned: its machine was removed from Alethio\nresult:\n/);
    assert.deepEqual(await endOf(kid), { state: "failed", detail: "node_removed" });
  });

  test("an idle parent is woken once with the reason", async () => {
    const m = await machine("idle");
    const root = await lead();
    await child(home, root, "kid", m);
    await home.fake.emit(root, [answer("waiting"), status("idle", { turn: 1 })]);
    await remove(m.node);
    const wake = await home.fake.job(root);
    home.fake.ack(wake);
    assert.ok(wake.body.kind === "prompt" && wake.body.text.includes(`work not returned: ${REMOVED}`), JSON.stringify(wake.body));
    await sleep(1_500);
    assert.equal((await events(root)).filter((e) => e.type === "prompt" && e.payload.origin?.kind === "wake").length, 1);
  });

  test("an accepted child still closing keeps its answer, and its work line names the removal", async () => {
    const m = await machine("closing");
    const root = await lead();
    const kid = await child(home, root, "kid", m);
    await accepted(m, kid);
    await remove(m.node);
    await endOf(kid);
    const w = await wait(root, "kid");
    assert.ok(w.text.includes(`verdict accept_unchecked after 0 send-back(s)\nwork not returned: ${REMOVED}\nresult:\nKDONE`), w.text);
  });

  test("work that was already pushed is still returned, with the removal beside it", async () => {
    const m = await machine("pushed");
    const root = await lead();
    const kid = await child(home, root, "kid", m);
    await accepted(m, kid);
    await m.fake.emit(kid, [checkpoint(m, kid)]);
    await remove(m.node);
    await endOf(kid);
    const w = await wait(root, "kid");
    assert.ok(w.text.includes(`work returned: branch alethio/${ulidOf(kid)}, commit ${COMMIT}.`) && w.text.includes(`\nnote: ${REMOVED}\nresult:\nKDONE`), w.text);
  });

  test("a child whose parent was already told gets no second message", async () => {
    const m = await machine("told");
    const root = await lead();
    const kid = await child(home, root, "kid", m);
    await accepted(m, kid);
    await m.fake.emit(kid, [checkpoint(m, kid), status("done")]);
    await wait(root, "kid");
    const reports = async () => (await events(root)).filter((e) => e.type === "agent_message" && e.payload.direction === "in").length;
    await until("the report", async () => (await reports()) === 1);
    await remove(m.node);
    await sleep(1_500);
    assert.equal(await reports(), 1);
  });

  test("the removed machine's agent has its live, unjudged children stopped, and no others", async () => {
    const m = await machine("middle");
    const other = await machine("other");
    const root = await lead();
    const mid = await child(home, root, "mid", m);
    const bystander = await child(home, root, "bystander", other);
    const working = await child(m, mid, "working", other);
    const judged = await child(m, mid, "judged", other);
    await accepted(other, judged);
    await remove(m.node);
    await endOf(mid);
    const close = await other.fake.job(working);
    other.fake.ack(close);
    assert.deepEqual(close.body, { kind: "close", reason: "killed" });
    await sleep(500);
    assert.deepEqual([await closes(working), await closes(judged), await closes(bystander)], [1, 1, 0]);
    const stopped = (await events(root)).filter((e) => e.type === "swarm" && e.payload.kind === "killed").map((e) => e.payload.subtree);
    assert.deepEqual(stopped, [[working]], "no stop is announced for the judged child, which is only closing");
  });

  test("a child on the same machine is left to end as failed, not cancelled by its parent's end", async () => {
    const m = await machine("same");
    const root = await lead();
    const mid = await child(home, root, "mid", m);
    const here = await child(m, mid, "here", m);
    await call(d, "SessionDO", mid, "nodeRemoved", [m.node]);
    await until("mid failed", async () => (await agents(root)).find((a) => a.name === "mid").state === "failed");
    await sleep(500);
    assert.equal(await closes(here), 0);
  });

  test("a spawn under way when its caller is stopped creates no child", async () => {
    const root = await lead();
    const mid = await child(home, root, "mid", home);
    const r = await call(d, "SwarmDO", `swarm:${ulidOf(root)}`, "__interleave", [
      "coord",
      [mid, "call-in-flight", "agents__spawn", spawnArgs("orphan", "home"), FORK],
      "kill",
      ["mid", "cancelled", { kind: "user", device: "device:00000000000000000000000001" }],
    ]);
    assert.equal(r.error, null);
    assert.deepEqual([r.result[0].ok, r.result[0].code], [false, "killed"]);
    assert.equal((await agents(root)).some((a) => a.name === "orphan"), false);
  });

  test("a session that reaches the list on a removed machine is ended by the alarm", async () => {
    const m = await machine("projected");
    m.fake.close();
    const s = await create({ node: m.node });
    await until("the summary", async () => (await summary(s))?.last_seq > 0);
    const listed = await summary(s);
    await call(d, "UserDO", "user:default", "__sql", [[`UPDATE devices SET revoked_at = '${new Date().toISOString()}' WHERE device_id = '${m.node}'`], null, false]);
    await call(d, "UserDO", "user:default", "upsertSummary", [{ ...listed, last_seq: listed.last_seq }]);
    assert.deepEqual(await endOf(s), { state: "failed", detail: "node_removed" });
  });

  test("the revocation is logged with its command even when another request commits meanwhile", async () => {
    const m = await machine("logged");
    const r = await call(d, "UserDO", "user:default", "__interleave", ["removeNode", [m.node], "authenticate", ["0".repeat(64), "node"]]);
    assert.equal(r.error, null);
    const log = (await call(d, "UserDO", "user:default", "__query", ["SELECT cmds, changes FROM repl_log ORDER BY seq DESC LIMIT 30"])).result as { cmds: string; changes: string }[];
    const revoked = log.filter((e) => e.changes.includes(m.node) && e.changes.includes('"devices"'));
    assert.match(revoked[0]!.cmds, /"removeNode"/);
  });

  test("the home machine is marked, and can be removed from a deployment of a set", async () => {
    assert.deepEqual((await views()).filter((v) => v.home).map((v) => v.node), [home.node]);
    await remove(home.node);
    await remove(home.node);
    assert.deepEqual((await views()).filter((v) => v.home), []);
  });
});

describe("remove machine on a desktop install", () => {
  test("the machine Alethio itself runs on cannot be removed", async () => {
    const s = await stack();
    try {
      const phone = await claimDevice(s);
      const n = await claimNode(s);
      const r = await s.api(`/api/nodes/${ulidOf(n.node)}`, { method: "DELETE", cookie: phone.cookie });
      assert.deepEqual([r.status, r.body], [409, { error: "not_allowed", message: "this is the machine Alethio itself runs on" }]);
      assert.equal((await s.api("/api/nodes", { cookie: phone.cookie })).body.length, 1);
    } finally {
      await s.stop();
    }
  });
});

describe("remove machine on a replica", () => {
  let L: Deployment;
  let R: Deployment;
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  test("after sync the replica refuses the token", async () => {
    L = await deployment("local", 1);
    R = await deployment("cf", 2);
    let cookie = "";
    const send = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`${L.url}${path}`, { method, headers: { "content-type": "application/json", origin: L.url, cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      assert.ok(r.ok, `${path}: ${await r.clone().text()}`);
      return r;
    };
    await send("POST", "/api/pair/claim", { code: L.codes.node, kind: "node", name: "home" });
    cookie = (await send("POST", "/api/pair/claim", { code: L.codes.device, kind: "device", name: "phone" })).headers.get("set-cookie")!.split(";")[0]!;
    const { code } = (await (await send("POST", "/api/pair/codes", { kind: "node" })).json()) as { code: string };
    const other = (await (await send("POST", "/api/pair/claim", { code, kind: "node", name: "other" })).json()) as { node: string; token: string };
    const created = (await (await send("POST", "/api/sessions", { client_request_id: "crq-replica", prompt: "replica", node: other.node, harness: "codex", model: "deepseek-flash", repo: REMOTE })).json()) as { session: string };
    await send("POST", "/api/replication/deployments", { url: R.url, sync: null, client_request_id: "remove-node-rep" });
    const onReplica = async () => (await fetch(`${R.url}/git/app/a/${ulidOf(created.session)}/info/refs?service=git-receive-pack`, { headers: { authorization: `Bearer ${other.token}` } })).status;
    await until("the session on the replica", async () => (await onReplica()) === 200, 40_000);
    await send("DELETE", `/api/nodes/${ulidOf(other.node)}`);
    await until("the refusal on the replica", async () => (await onReplica()) === 401, 40_000);
  });
});
