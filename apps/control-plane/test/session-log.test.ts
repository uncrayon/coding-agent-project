import type { NodeEvent, NodeId, SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeNode } from "../dev/fake-node.ts";
import { startWorkerd } from "../dev/workerd.ts";
import { claimNode, createSession, events, freePort, paired, readSqlite, sleep, stack, until, writeSqlite, type Paired, type Stack } from "./lib.ts";

const PORT = await freePort();
const chunk = (text: string) => ({ type: "message_chunk" as const, payload: { channel: "answer", text, parts: 1, meta: [null] } });

describe("session-log", () => {
  let s: Stack;
  let p: Paired;
  let fake: FakeNode;

  before(async () => {
    s = await stack(PORT);
    p = await paired(s);
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello();
  });
  after(async () => {
    fake.close();
    await s.stop();
  });

  test("init twice is one epoch, prompt and queued", async () => {
    const session = await createSession(s, p, "crq-init-twice");
    await s.wd.kill();
    writeSqlite(s.data, "UserDO", [`UPDATE create_requests SET init_done = 0 WHERE session = '${session}'`], "SELECT 1 FROM sqlite_master WHERE name = 'create_requests'");
    await s.restart();
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello();
    assert.equal(await createSession(s, p, "crq-init-twice"), session, "the retry calls init again on the same session");
    const log = await events(s, p, session);
    assert.deepEqual(
      log.map((e) => [e.seq, e.type, e.eid, e.actor.kind]),
      [
        [1, "epoch", `cp/${session.slice(8)}/epoch/16`, "control_plane"],
        [2, "prompt", `cp/${session.slice(8)}/prompt`, "user"],
        [3, "status", `cp/${session.slice(8)}/queued`, "control_plane"],
      ],
    );
    assert.equal(log[0].payload.epoch, 16);
    assert.ok(log.every((e) => e.epoch === 16));
    assert.equal(log[1].actor.device, p.device);
  });

  test("foreign node batch rejected", async () => {
    const session = (await createSession(s, p)) as SessionId;
    const { body } = await s.api("/api/pair/codes", { body: { kind: "node" }, cookie: p.cookie });
    const other = await claimNode(s, body.code, "other");
    const intruder = await FakeNode.connect(s.url, other.token, other.node as NodeId);
    await intruder.hello();
    const r = await intruder.batch(session, [intruder.event(session, chunk("hi"))]);
    assert.deepEqual(r, { t: "reject", session, reason: "forbidden", eid: null });
    const spoofed = intruder.event(session, chunk("hi"));
    spoofed.eid = `${p.node}/ev_01JX0000000000000000000000` as never;
    spoofed.actor = { kind: "agent", harness: "claude-code" } as never;
    assert.equal((await intruder.batch(session, [spoofed])).t, "reject", "another node's eid prefix does not help");
    intruder.close();
    assert.equal((await events(s, p, session)).length, 3);
  });

  test("node approval event rejected", async () => {
    const session = (await createSession(s, p)) as SessionId;
    const e = fake.event(session, { type: "approval", payload: { request_id: "apr_01JX0000000000000000000000", outcome: "selected", option_id: "allow" } });
    assert.deepEqual(await fake.batch(session, [e]), { t: "reject", session, reason: "forbidden", eid: null });
    assert.equal((await events(s, p, session)).length, 3);
  });

  test("node actor user rejected", async () => {
    const session = (await createSession(s, p)) as SessionId;
    const e = fake.event(session, { ...chunk("x"), actor: { kind: "user", device: p.device } as never });
    assert.equal((await fake.batch(session, [e])).t, "reject");
    const cp = fake.event(session, { ...chunk("x"), actor: { kind: "control_plane" } });
    assert.equal((await fake.batch(session, [cp])).t, "reject");
    const harness = fake.event(session, { ...chunk("x"), actor: { kind: "agent", harness: "codex" } as never });
    assert.deepEqual(await fake.batch(session, [harness]), { t: "reject", session, reason: "forbidden", eid: harness.eid });
    assert.equal((await events(s, p, session)).length, 3);
  });

  test("node eid with cp prefix rejected", async () => {
    const session = (await createSession(s, p)) as SessionId;
    const e = fake.event(session, chunk("x"));
    e.eid = `cp/${session.slice(8)}/approval/apr_01JX0000000000000000000000` as never;
    e.actor = { kind: "agent", harness: "claude-code" } as never;
    assert.equal((await fake.batch(session, [e])).t, "reject");
    assert.equal((await events(s, p, session)).length, 3);
  });

  test("same eid different body rejected and logged", async () => {
    const session = (await createSession(s, p)) as SessionId;
    const e = fake.event(session, chunk("first"));
    const ok = await fake.batch(session, [e]);
    assert.equal(ok.t, "ack");
    assert.deepEqual(await fake.batch(session, [e]), ok, "an identical resend gets the same seq");
    const changed = { ...e, payload: { ...e.payload, text: "second" } } as NodeEvent;
    assert.deepEqual(await fake.batch(session, [changed]), { t: "reject", session, reason: "eid_conflict", eid: e.eid });
    const log = await events(s, p, session);
    assert.equal(log.filter((x) => x.eid === e.eid).length, 1);
    assert.equal(log.find((x) => x.eid === e.eid).payload.text, "first");
    const error = log.at(-1);
    assert.equal(error.type, "error");
    assert.equal(error.actor.kind, "control_plane");
    assert.ok(error.payload.message.includes(e.eid));
  });

  test("oversize event rejected", async () => {
    const session = (await createSession(s, p)) as SessionId;
    const big = fake.event(session, chunk("x".repeat(300 << 10)));
    assert.deepEqual(await fake.batch(session, [big]), { t: "reject", session, reason: "too_large", eid: null });
    assert.equal((await events(s, p, session)).length, 3);
  });

  test("gap check survives restart", async () => {
    const session = (await createSession(s, p)) as SessionId;
    const first = [1, 2, 3].map((i) => fake.event(session, chunk(`c${i}`)));
    assert.equal((await fake.batch(session, first)).t, "ack");
    await s.restart("SIGKILL");
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello();
    const skipped = { ...first[2]!, eid: `${p.node}/ev_01JX0000000000000000000005`, node_seq: 5 } as NodeEvent;
    assert.deepEqual(await fake.batch(session, [skipped]), { t: "reject", session, reason: "gap", expected_node_seq: 4 });
    const next = { ...first[2]!, eid: `${p.node}/ev_01JX0000000000000000000004`, node_seq: 4 } as NodeEvent;
    assert.equal((await fake.batch(session, [next])).t, "ack");
  });

  test("stream sends events after `after`, then live events", async () => {
    const session = (await createSession(s, p)) as SessionId;
    const ws = new WebSocket(`${s.url.replace("http", "ws")}/api/sessions/${session.slice(8)}/stream?after=1`, { headers: { cookie: p.cookie, origin: s.origin } } as never);
    const seen: number[] = [];
    ws.addEventListener("message", (m) => seen.push(...JSON.parse(String(m.data)).events.map((e: { seq: number }) => e.seq)));
    await new Promise((r) => ws.addEventListener("open", r));
    await until("backlog", () => seen.length === 2);
    await fake.batch(session, [fake.event(session, chunk("live"))]);
    await until("live event", () => seen.length === 3);
    assert.deepEqual(seen, [2, 3, 4]);
    ws.close();
    const foreign = new WebSocket(`${s.url.replace("http", "ws")}/api/sessions/${session.slice(8)}/stream`, { headers: { cookie: p.cookie, origin: "http://evil.example" } } as never);
    let frames = 0;
    foreign.addEventListener("message", () => frames++);
    const code = await new Promise((r) => foreign.addEventListener("close", (e) => r(e.code)));
    assert.deepEqual([code, frames], [4403, 0], "a foreign Origin gets no events and close code 4403");
  });

  test("resend after kill -9 loses and duplicates nothing", async () => {
    const sessions: SessionId[] = [];
    for (let i = 0; i < 16; i++) sessions.push((await createSession(s, p)) as SessionId);
    const sent = new Map<string, NodeEvent[]>(sessions.map((x) => [x, []]));
    let persistedUnacked = 0;
    let rounds = 0;
    for (; rounds < 10 && persistedUnacked === 0; rounds++) {
      const inFlight = new Map<string, NodeEvent[]>();
      let alive = true;
      const appenders = sessions.map(async (session) => {
        while (alive) {
          const batch = [fake.event(session, chunk(`r${rounds}`)), fake.event(session, chunk(`r${rounds}b`))];
          sent.get(session)!.push(...batch);
          inFlight.set(session, batch);
          const r = await Promise.race([fake.batch(session, batch), fake.closed.then(() => null)]);
          if (!r) return;
          assert.equal(r.t, "ack");
          inFlight.delete(session);
        }
      });
      await sleep(300 + Math.random() * 900);
      await s.wd.kill("SIGKILL");
      alive = false;
      await Promise.all(appenders);
      const unacked = [...inFlight.values()].flat().map((e) => e.eid);
      const onDisk = new Set(readSqlite(s.data, "SessionDO", "SELECT eid FROM events").map((r) => r.eid));
      persistedUnacked += unacked.filter((eid) => onDisk.has(eid)).length;
      s.wd = await startWorkerd({ data: s.data, port: s.port, env: s.env, quiet: true });
      fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
      await fake.hello();
      for (const [session, batch] of inFlight) assert.equal((await fake.batch(session as SessionId, batch)).t, "ack");
    }
    let logged = 0;
    let duplicates = 0;
    let gaps = 0;
    let total = 0;
    for (const session of sessions) {
      const log = (await events(s, p, session)).filter((e) => e.node_seq !== null);
      const eids = new Set(log.map((e) => e.eid));
      logged += log.length;
      duplicates += log.length - eids.size;
      gaps += log.some((e, i) => e.node_seq !== i + 1) ? 1 : 0;
      total += sent.get(session)!.length;
      assert.deepEqual(log.map((e) => e.eid), sent.get(session)!.map((e) => e.eid));
    }
    console.log(`OBSERVE resend_after_kill: sent=${total} logged=${logged} duplicates=${duplicates} gaps=${gaps} persisted_unacked_at_kill=${persistedUnacked} rounds=${rounds}`);
    assert.equal(logged, total);
    assert.equal(duplicates, 0);
    assert.equal(gaps, 0);
    assert.ok(persistedUnacked >= 1, "a kill landed between commit and ack");
  });
});
