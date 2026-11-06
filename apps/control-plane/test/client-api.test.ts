import { ids, type Actor, type NodeId, type SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeNode } from "../dev/fake-node.ts";
import { ulid } from "../src/util.ts";
import { createSession, events, freePort, paired, stack, until, writeSqlite, type Paired, type Stack } from "./lib.ts";

const PORT = await freePort();
const agent: Actor = { kind: "agent", harness: ids.harness("claude-code") };
const options = [
  { option_id: "allow", kind: "allow_once", name: "Allow" },
  { option_id: "reject", kind: "reject_once", name: "Reject" },
];

describe("client-api", () => {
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

  const uri = (session: string) => `/api/sessions/${session.slice(8)}`;

  /** A session whose node has started it and raised one approval request. */
  async function awaiting(): Promise<{ session: SessionId; request_id: string }> {
    const session = (await createSession(s, p)) as SessionId;
    fake.ack(await fake.job(session));
    const request_id = `apr_${ulid()}`;
    const r = await fake.batch(session, [
      fake.event(session, { type: "status", payload: { state: "starting" } }),
      fake.event(session, { type: "status", payload: { state: "running" } }),
      fake.event(session, { type: "approval_request", actor: agent, payload: { request_id, tool_call_id: "tc_1", options, raw: {} } }),
    ]);
    assert.equal(r.t, "ack");
    return { session, request_id };
  }

  test("same client_request_id returns same session", async () => {
    const [a, b] = await Promise.all([createSession(s, p, "double-tap"), createSession(s, p, "double-tap")]);
    assert.equal(a, b);
    assert.equal(await createSession(s, p, "double-tap"), a);
    assert.equal((await s.api("/api/sessions", { cookie: p.cookie })).body.filter((x: { session: string }) => x.session === a).length, 1);
    assert.equal((await events(s, p, a)).length, 3);
  });

  test("init failure is retried by alarm", async () => {
    await s.wd.kill();
    const session = `session:${ulid()}`;
    const request = {
      session,
      node: p.node,
      harness: "claude-code",
      model: "deepseek-flash",
      repo: { provider: "node_local", node: p.node, name: "scratch" },
      prompt: "planted",
      device: p.device,
      created_at: new Date().toISOString(),
    };
    writeSqlite(
      s.data,
      "UserDO",
      [`INSERT INTO create_requests(client_request_id, session, init_done, request) VALUES ('planted', '${session}', 0, '${JSON.stringify(request)}')`],
      "SELECT 1 FROM sqlite_master WHERE name = 'create_requests'",
    );
    await s.restart();
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello();
    assert.equal((await s.api("/api/me", { cookie: p.cookie })).status, 200, "any request wakes the UserDO");
    const listed = await until("the alarm to init the session", async () =>
      (await s.api("/api/sessions", { cookie: p.cookie })).body.find((x: { session: string }) => x.session === session),
    );
    assert.equal(listed.title, "planted");
    assert.deepEqual((await events(s, p, session)).map((e) => e.type), ["epoch", "prompt", "status"]);
    const job = await fake.job(session as SessionId);
    assert.equal(job.body.kind, "start_session");
    fake.ack(job);
  });

  test("session list carries the summary the SessionDO pushes", async () => {
    const { session } = await awaiting();
    const row = await until("summary with the pending approval", async () => {
      const list = (await s.api("/api/sessions", { cookie: p.cookie })).body;
      const r = list.find((x: { session: string }) => x.session === session);
      return r?.state === "awaiting_approval" ? { r, first: list[0].session } : null;
    });
    assert.equal(row.r.pending_approvals, 1);
    assert.equal(row.r.last_seq, 6);
    assert.equal(row.first, session, "newest first");
  });

  test("second approval gets 409 with first decision", async () => {
    const { session, request_id } = await awaiting();
    const first = await s.api(`${uri(session)}/approvals`, { cookie: p.cookie, body: { request_id, option_id: "allow" } });
    assert.equal(first.status, 200);
    assert.equal(first.body.seq, 7);
    const second = await s.api(`${uri(session)}/approvals`, { cookie: p.cookie, body: { request_id, option_id: "reject" } });
    assert.equal(second.status, 409);
    assert.deepEqual(second.body, { error: "already_decided", decision: { request_id, outcome: "selected", option_id: "allow" } });
  });

  test("option_id must be one offered", async () => {
    const { session, request_id } = await awaiting();
    const r = await s.api(`${uri(session)}/approvals`, { cookie: p.cookie, body: { request_id, option_id: "allow_always" } });
    assert.equal(r.status, 400);
    assert.deepEqual(r.body, { error: "bad_option" });
  });

  test("unknown request gets 409", async () => {
    const { session } = await awaiting();
    const r = await s.api(`${uri(session)}/approvals`, { cookie: p.cookie, body: { request_id: `apr_${ulid()}`, option_id: "allow" } });
    assert.equal(r.status, 409);
    assert.deepEqual(r.body, { error: "unknown_request" });
  });

  test("decision after terminal gets 409", async () => {
    const { session, request_id } = await awaiting();
    await fake.batch(session, [fake.event(session, { type: "status", payload: { state: "failed", detail: "test" } })]);
    const r = await s.api(`${uri(session)}/approvals`, { cookie: p.cookie, body: { request_id, option_id: "allow" } });
    assert.equal(r.status, 409);
    assert.deepEqual(r.body, { error: "session_ended" });
    const cancel = await s.api(`${uri(session)}/cancel`, { cookie: p.cookie, body: { client_request_id: "late" } });
    assert.equal(cancel.status, 409);
    assert.deepEqual(cancel.body, { error: "session_ended" });
  });

  test("approval actor is the cookie device", async () => {
    const { session, request_id } = await awaiting();
    await s.api(`${uri(session)}/approvals`, { cookie: p.cookie, body: { request_id, option_id: "allow", actor: { kind: "control_plane" } } });
    const log = await events(s, p, session);
    const approval = log.find((e) => e.type === "approval");
    const req = log.find((e) => e.type === "approval_request");
    assert.deepEqual(approval.actor, { kind: "user", device: p.device });
    assert.equal(approval.eid, `cp/${session.slice(8)}/approval/${request_id}`);
    assert.equal(approval.causation_id, req.eid);
    const job = await fake.next((f) => f.t === "job" && f.session === session && f.body.kind === "approval_decision");
    assert.deepEqual(job.t === "job" && job.body, { kind: "approval_decision", decision: { request_id, outcome: "selected", option_id: "allow" } });
    const byEid = await s.api(`${uri(session)}/events/by-eid/${encodeURIComponent(approval.eid)}`, { cookie: p.cookie });
    assert.deepEqual(byEid.body, { seq: approval.seq });
    assert.equal((await s.api(`${uri(session)}/events/by-eid/${encodeURIComponent("cp/nope")}`, { cookie: p.cookie })).status, 404);
  });

  test("cancel appends cancel_request once per client_request_id", async () => {
    const { session } = await awaiting();
    const a = await s.api(`${uri(session)}/cancel`, { cookie: p.cookie, body: { client_request_id: "stop" } });
    const b = await s.api(`${uri(session)}/cancel`, { cookie: p.cookie, body: { client_request_id: "stop" } });
    assert.equal(a.status, 200);
    assert.deepEqual(a.body, b.body);
    const cancels = (await events(s, p, session)).filter((e) => e.type === "cancel_request");
    assert.equal(cancels.length, 1);
    assert.deepEqual(cancels[0].actor, { kind: "user", device: p.device });
  });

  test("node token on approvals gets 401", async () => {
    const { session, request_id } = await awaiting();
    for (const auth of [{ cookie: `alethio_device=${p.token}` }, { headers: { authorization: `Bearer ${p.token}` } }]) {
      const r = await s.api(`${uri(session)}/approvals`, { ...auth, body: { request_id, option_id: "allow" } });
      assert.equal(r.status, 401);
    }
    assert.equal((await events(s, p, session)).filter((e) => e.type === "approval").length, 0);
  });

  test("node token on sessions gets 401", async () => {
    const body = { client_request_id: "x", prompt: "x", node: p.node, harness: "claude-code", model: "m", repo: { provider: "node_local", node: p.node, name: "scratch" } };
    for (const auth of [{ cookie: `alethio_device=${p.token}` }, { headers: { authorization: `Bearer ${p.token}` } }]) {
      assert.equal((await s.api("/api/sessions", { ...auth, body })).status, 401);
      assert.equal((await s.api("/api/sessions", auth)).status, 401);
      assert.equal((await s.api("/api/nodes", auth)).status, 401);
    }
  });

  test("create rejects an unknown node and a malformed body", async () => {
    const other = `node:${ulid()}`;
    const bad = { client_request_id: "y", prompt: "x", node: other, harness: "claude-code", model: "m", repo: { provider: "node_local", node: other, name: "scratch" } };
    assert.deepEqual((await s.api("/api/sessions", { cookie: p.cookie, body: bad })).body, { error: "bad_request" });
    assert.equal((await s.api("/api/sessions", { cookie: p.cookie, body: "[]" })).status, 400);
  });

  test("stream ends with a close code instead of an unreadable upgrade status", async () => {
    const closeCode = (path: string, headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`${s.url.replace(/^http/, "ws")}${path}`, { headers } as never);
        ws.addEventListener("close", (e) => resolve(e.code));
        ws.addEventListener("error", () => {});
        setTimeout(() => reject(new Error(`no close on ${path}`)), 5000);
      });
    const session = await createSession(s, p);
    const live = `${uri(session)}/stream?after=0`;
    assert.equal(await closeCode(live, { origin: s.origin }), 4401, "no cookie");
    assert.equal(await closeCode(live, { origin: s.origin, cookie: "alethio_device=forged" }), 4401, "unknown cookie");
    assert.equal(await closeCode(live, { origin: "http://evil.example", cookie: p.cookie }), 4403, "foreign Origin");
    assert.equal(await closeCode(`/api/sessions/${ulid()}/stream?after=0`, { origin: s.origin, cookie: p.cookie }), 4404, "unknown session");
  });
});
