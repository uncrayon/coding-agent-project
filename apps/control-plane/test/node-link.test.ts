import { ids, type Actor, type NodeId, type SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { AGENT_CAPABILITIES, FakeNode } from "../dev/fake-node.ts";
import { startWorkerd } from "../dev/workerd.ts";
import { ulid } from "../src/util.ts";
import { createSession, events, paired, readSqlite, sleep, stack, until, writeSqlite, type Paired, type Stack } from "./lib.ts";

const agent: Actor = { kind: "agent", harness: ids.harness("claude-code") };
const options = [
  { option_id: "allow", kind: "allow_once", name: "Allow" },
  { option_id: "reject", kind: "reject_once", name: "Reject" },
];

function approvalRequest(fake: FakeNode, session: SessionId, tool = "tc_1") {
  const request_id = `apr_${ulid()}`;
  return { request_id, event: fake.event(session, { type: "approval_request", actor: agent, payload: { request_id, tool_call_id: tool, options, raw: {} } }) };
}

async function running(fake: FakeNode, session: SessionId) {
  const r = await fake.batch(session, [
    fake.event(session, { type: "status", payload: { state: "starting" } }),
    fake.event(session, { type: "status", payload: { state: "running" } }),
  ]);
  assert.equal(r.t, "ack");
}

function sessionFile(data: string, session: string): string {
  const dir = join(data, "control-plane-SessionDO");
  return readdirSync(dir).find(
    (f) => f.endsWith(".sqlite") && f !== "metadata.sqlite" && readSqlite(data, "SessionDO", `SELECT 1 FROM events WHERE eid = 'cp/${session.slice(8)}/prompt'`, f).length > 0,
  )!;
}

/** Frames of type `job` that arrive within `ms`. */
async function jobsWithin(fake: FakeNode, ms: number) {
  const before = fake.frames.length;
  await sleep(ms);
  return fake.frames.slice(before).filter((f) => f.t === "job");
}

describe("node-link", () => {
  let s: Stack;
  let p: Paired;

  before(async () => {
    s = await stack({ ALETHIO_LIVENESS_MS: "1500" });
    p = await paired(s);
  });
  after(async () => s.stop());

  const connect = async (hello = true) => {
    const fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    if (hello) await fake.hello();
    return fake;
  };

  test("bad token, bad protocol and a second socket get 4001, 4002 and 4003", async () => {
    const bad = await FakeNode.connect(s.url, "not-a-token", p.node as NodeId);
    assert.equal((await bad.closed).code, 4001);
    const old = await connect(false);
    old.send({ t: "hello", protocol: 2, node: p.node, name: "x", version: "x", capabilities: { os: "x", harnesses: [], gateway: { models: [] } }, pending_events: 0 });
    assert.equal((await old.closed).code, 4002);
    const first = await connect();
    const second = await connect();
    assert.equal((await first.closed).code, 4003);
    second.close();
  });

  test("job redelivered after reconnect until acked", async () => {
    let fake = await connect();
    const session = (await createSession(s, p)) as SessionId;
    const job = await fake.job(session);
    assert.equal(job.body.kind, "start_session");
    assert.equal(job.eid, `cp/${session.slice(8)}/prompt`);
    fake.close();
    fake = await connect();
    const again = await fake.job(session);
    assert.deepEqual(again, job);
    fake.ack(again);
    fake.close();
    fake = await connect();
    assert.deepEqual(await jobsWithin(fake, 500), [], "an acked job is not sent again");
    fake.close();
  });

  test("a session stopped after its start job was lost still tells the machine, and one never sent a start gets none", async () => {
    const limits = { budget: { tokens: null, nanousd: 1_000_000, wall_ms: 3_600_000 }, max_depth: 1, max_fanout: 1, max_agents: 2, max_pair_rounds: 1, max_turns: 8, send_back_rounds: 1, stuck_after_ms: 300_000, coordination_budget_pct: 10 };
    const stoppedWhileQueued = async (sent: boolean) => {
      let fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
      await fake.hello("laptop", AGENT_CAPABILITIES);
      if (!sent) fake.close();
      const created = await s.api("/api/sessions", { cookie: p.cookie, body: { client_request_id: `crq-${ulid()}`, prompt: "work", node: p.node, harness: "claude-code", model: "deepseek-flash", repo: { provider: "node_local", node: p.node, name: "scratch" }, limits } });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const session = created.body.session as SessionId;
      // The link drops before the job_ack.
      if (sent) {
        assert.equal((await fake.job(session)).body.kind, "start_session");
        fake.close();
      }
      assert.equal((await s.api(`/api/sessions/${session.slice(8)}/cancel`, { cookie: p.cookie, body: { client_request_id: `stop-${ulid()}` } })).status, 200);
      await until("the session cancelled", async () => (await events(s, p, session)).some((e) => e.type === "status" && e.payload.state === "cancelled"));
      fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
      await fake.hello("laptop", AGENT_CAPABILITIES);
      const cancel = await fake.job(session);
      fake.ack(cancel);
      const close = await fake.job(session);
      fake.ack(close);
      await sleep(300);
      const later = fake.frames.filter((f) => f.t === "job" && f.session === session).length;
      fake.close();
      return [cancel.body.kind, close.body.kind, later];
    };
    assert.deepEqual(await stoppedWhileQueued(true), ["cancel", "close", 2]);
    assert.deepEqual(await stoppedWhileQueued(false), ["cancel", "close", 2]);
  });

  test("a child whose start job was lost is told to close when its tree is stopped or it times out unstarted", async () => {
    const limits = { budget: { tokens: null, nanousd: 1_000_000, wall_ms: 3_600_000 }, max_depth: 1, max_fanout: 1, max_agents: 2, max_pair_rounds: 1, max_turns: 8, send_back_rounds: 1, stuck_after_ms: 300_000, coordination_budget_pct: 10 };
    for (const how of ["stop", "timeout"] as const) {
      let fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
      await fake.hello("laptop", AGENT_CAPABILITIES);
      const created = await s.api("/api/sessions", { cookie: p.cookie, body: { client_request_id: `crq-${ulid()}`, prompt: "lead", node: p.node, harness: "claude-code", model: "deepseek-flash", repo: { provider: "node_local", node: p.node, name: "scratch" }, limits, approval_floor: "none" } });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const root = created.body.session as SessionId;
      fake.ack(await fake.job(root));
      await fake.emit(root, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
      const spawned = await fake.coord(root, "agents__spawn", { name: "kid", harness: "codex", model: "deepseek-flash", workspace: "fork", brief: { goal: "do the thing", acceptance: [{ id: "c1", text: "say done", check: { kind: "result_contains", text: "done" } }], report: "one line", roster: [] } });
      const kid = (spawned.data as { session: SessionId }).session;
      // The machine has the start; its job_ack never arrives.
      assert.equal((await fake.job(kid)).body.kind, "start_session");
      fake.close();
      if (how === "stop") assert.equal((await s.api(`/api/sessions/${root.slice(8)}/cancel`, { cookie: p.cookie, body: { client_request_id: `stop-${ulid()}` } })).status, 200);
      else {
        await s.wd.kill();
        writeSqlite(s.data, "SwarmDO", [`UPDATE agents SET created_at = created_at - 600000 WHERE session = '${kid}'`], `SELECT 1 FROM agents WHERE session = '${kid}'`);
        await s.restart();
      }
      await until("the child ended", async () => (await events(s, p, kid)).some((e) => e.type === "status" && ["cancelled", "failed"].includes(e.payload.state)), 30_000);
      fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
      await fake.hello("laptop", AGENT_CAPABILITIES);
      const job = await fake.job(kid);
      assert.deepEqual(job.body, { kind: "close", reason: how === "stop" ? "cancelled" : "failed" }, how);
      fake.ack(job);
      fake.close();
    }
  });

  test("jobs for one session arrive in seq order, one at a time", async () => {
    const fake = await connect();
    const session = (await createSession(s, p)) as SessionId;
    const start = await fake.job(session);
    await running(fake, session);
    const a = approvalRequest(fake, session, "tc_a");
    const b = approvalRequest(fake, session, "tc_b");
    assert.equal((await fake.batch(session, [a.event, b.event])).t, "ack");
    const uri = `/api/sessions/${session.slice(8)}`;
    assert.equal((await s.api(`${uri}/approvals`, { cookie: p.cookie, body: { request_id: b.request_id, option_id: "allow" } })).status, 200);
    assert.equal((await s.api(`${uri}/approvals`, { cookie: p.cookie, body: { request_id: a.request_id, option_id: "reject" } })).status, 200);
    assert.equal((await s.api(`${uri}/cancel`, { cookie: p.cookie, body: { client_request_id: "stop-1" } })).status, 200);
    assert.deepEqual(await jobsWithin(fake, 300), [], "nothing else is sent while the start job is unacked");
    const seen = [start];
    fake.ack(start);
    for (let i = 0; i < 3; i++) {
      const j = await fake.job(session);
      seen.push(j);
      assert.deepEqual(await jobsWithin(fake, 100), [], "one job in flight");
      fake.ack(j);
    }
    assert.deepEqual(
      seen.map((j) => [j.body.kind, j.body.kind === "approval_decision" ? j.body.decision.request_id : null]),
      [["start_session", null], ["approval_decision", b.request_id], ["approval_decision", a.request_id], ["cancel", null]],
    );
    const seqs = seen.map((j) => j.seq);
    assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y));
    fake.close();
  });

  test("delivery cache wiped still delivers every command once after dedupe", async () => {
    let fake = await connect();
    const session = (await createSession(s, p)) as SessionId;
    const start = await fake.job(session);
    fake.ack(start);
    await running(fake, session);
    const a = approvalRequest(fake, session);
    await fake.batch(session, [a.event]);
    await s.api(`/api/sessions/${session.slice(8)}/approvals`, { cookie: p.cookie, body: { request_id: a.request_id, option_id: "allow" } });
    const decision = await fake.job(session);
    fake.ack(decision);
    await until("the ack to land", () => readSqlite(s.data, "NodeDO", "SELECT acked_seq FROM delivery").some((r) => r.acked_seq === decision.seq));
    fake.close();
    await s.wd.kill();
    writeSqlite(s.data, "NodeDO", ["DELETE FROM delivery"], "SELECT 1 FROM sqlite_master WHERE name = 'delivery'");
    await s.restart();
    fake = await connect();
    const seen = new Set<string>();
    const executed: string[] = [];
    for (;;) {
      const j = await fake.job(session, 2000).catch(() => null);
      if (!j) break;
      if (!seen.has(j.eid)) executed.push(j.eid);
      seen.add(j.eid);
      fake.ack(j, false);
    }
    const commands = (await events(s, p, session)).filter((e) => ["prompt", "approval", "cancel_request"].includes(e.type)).map((e) => e.eid);
    assert.deepEqual(executed, commands);
    fake.close();
  });

  test("second batch waits for ack", async () => {
    const fake = await connect();
    const session = (await createSession(s, p)) as SessionId;
    const chunk = (text: string) => fake.event(session, { type: "message_chunk", actor: agent, payload: { channel: "answer", text, parts: 1, meta: [null] } });
    const one = Array.from({ length: 200 }, (_, i) => chunk(`${i}`.padEnd(4000, ".")));
    const two = [chunk("small")];
    fake.send({ t: "events", session, events: one });
    fake.send({ t: "events", session, events: two });
    const acks = await until("both acks", () => {
      const got = fake.frames.filter((f) => f.t === "ack" && f.session === session);
      return got.length === 2 ? got : null;
    });
    assert.deepEqual(acks.flatMap((a) => (a.t === "ack" ? a.acks.map((x) => x.eid) : [])), [...one, ...two].map((e) => e.eid));
    const log = (await events(s, p, session)).filter((e) => e.type === "message_chunk");
    assert.deepEqual(log.map((e) => e.node_seq), Array.from({ length: 201 }, (_, i) => i + 1));
    fake.close();
  });

  test("ping answered without waking the object", async () => {
    const fake = await connect();
    const lastFrame = () => readSqlite(s.data, "NodeDO", "SELECT value FROM meta WHERE key = 'last_frame_at'")[0]!.value;
    const before = lastFrame();
    const seenBefore = (await s.api("/api/nodes", { cookie: p.cookie })).body[0].last_seen;
    await sleep(20);
    assert.equal(await fake.ping(), "pong");
    assert.equal(await fake.ping(), "pong");
    assert.equal(lastFrame(), before, "the NodeDO handler did not run for ping");
    const seenAfter = (await s.api("/api/nodes", { cookie: p.cookie })).body[0].last_seen;
    assert.ok(Date.parse(seenAfter) > Date.parse(seenBefore), "the auto-response timestamp counts as seen");
    fake.close();
  });

  test("offline after liveness window without ping", async () => {
    const fake = await connect();
    const online = async () => (await s.api("/api/nodes", { cookie: p.cookie })).body[0].online;
    assert.equal(await online(), true);
    await sleep(1700);
    assert.equal(await online(), false, "no frame or ping for longer than ALETHIO_LIVENESS_MS");
    await fake.ping();
    assert.equal(await online(), true);
    const nodes = (await s.api("/api/nodes", { cookie: p.cookie })).body;
    assert.equal(nodes[0].capabilities.harnesses[0].id, "claude-code");
    fake.close();
    await fake.closed;
    await until("socket gone", async () => (await online()) === false);
  });
});

// Its own stack: alarms left behind by other tests would also write metadata.sqlite.
describe("node-link: kick", () => {
  let s: Stack;
  let p: Paired;

  before(async () => {
    s = await stack();
    p = await paired(s);
  });
  after(async () => s.stop());

  const connect = async () => {
    const fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello();
    return fake;
  };

  // test/kill-between.ts sends kill -9 between the approval's commit and its kick. Rounds
  // repeat until one lands there.
  test("kick alarm delivers after a failed kick", async () => {
    let lost = 0;
    let delivered = 0;
    let rounds = 0;
    for (; rounds < 20 && lost === 0; rounds++) {
      let fake = await connect();
      const session = (await createSession(s, p)) as SessionId;
      fake.ack(await fake.job(session));
      await running(fake, session);
      const a = approvalRequest(fake, session);
      await fake.batch(session, [a.event]);
      const file = join(s.data, "control-plane-SessionDO", sessionFile(s.data, session));
      const watcher = spawn(process.execPath, ["--no-warnings", join(import.meta.dirname, "kill-between.ts"), file, `cp/${session.slice(8)}/approval/${a.request_id}`, String(s.wd.proc.pid)]);
      await new Promise((r) => watcher.stdout.once("data", r));
      const outcome = new Promise<number | null>((r) => watcher.on("exit", r));
      void s.api(`/api/sessions/${session.slice(8)}/approvals`, { cookie: p.cookie, body: { request_id: a.request_id, option_id: "allow" } }).catch(() => null);
      console.log(`round ${rounds}: watcher exit ${await outcome}`);
      await s.wd.kill("SIGKILL");
      await s.wd.exited;
      const approval = readSqlite(
        s.data,
        "SessionDO",
        `SELECT seq, (SELECT value FROM local_meta WHERE key = 'kicked_seq') AS kicked FROM events WHERE eid = 'cp/${session.slice(8)}/approval/${a.request_id}'`,
      )[0];
      const kickLost = approval !== undefined && Number(approval.kicked ?? 0) < Number(approval.seq);
      s.wd = await startWorkerd({ data: s.data, port: s.port, env: s.env, quiet: true });
      if (approval === undefined) continue;
      if (kickLost) {
        lost++;
        await until("the alarm to retry the kick with no request to the session", () => {
          const row = readSqlite(s.data, "SessionDO", `SELECT (SELECT value FROM local_meta WHERE key = 'kicked_seq') AS kicked FROM events WHERE eid = 'cp/${session.slice(8)}/approval/${a.request_id}'`)[0];
          return row && Number(row.kicked) >= Number(approval.seq);
        });
      }
      fake = await connect();
      const job = await fake.next<Extract<typeof fake.frames[number], { t: "job" }>>((f) => f.t === "job" && f.session === session && f.body.kind === "approval_decision");
      assert.equal(job.seq, Number(approval.seq));
      delivered++;
      fake.close();
    }
    console.log(`OBSERVE kick_lost_at_kill: ${lost} delivered_after_restart: ${delivered} rounds: ${rounds}`);
    assert.ok(lost >= 1, "a kill landed between the approval commit and its kick");
  });
});
