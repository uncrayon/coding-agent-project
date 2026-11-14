// The node's `capabilities` frame (docs/M5-PLAN.md §1.4): a harness that becomes ready after the
// hello is placed without a reconnect, through the same store as the hello.
import type { HarnessId, NodeCapabilities, NodeId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FAKE_CAPABILITIES, FakeNode } from "../dev/fake-node.ts";
import { claimNode, paired, stack, until, type Paired, type Stack } from "./lib.ts";

const WITH_UPDATES = ["capabilities"];

/** FAKE_CAPABILITIES with codex in `state` and a probe record, and the `capabilities` feature named. */
function codex(state: "ready" | "broken", probe: object | null): NodeCapabilities {
  return {
    ...FAKE_CAPABILITIES,
    features: WITH_UPDATES,
    harnesses: FAKE_CAPABILITIES.harnesses.map((h) =>
      h.id === "codex" ? { ...h, state, detail: state === "broken" ? "initialize timed out after 30 s" : null, ...(probe ? { probe } : {}) } : h,
    ) as NodeCapabilities["harnesses"],
  };
}

const create = (s: Stack, p: Paired, crq: string) =>
  s.api("/api/sessions", {
    cookie: p.cookie,
    body: { client_request_id: crq, prompt: "hi", node: null, harness: "codex", model: "deepseek-flash", repo: { provider: "node_local", node: p.node, name: "scratch" } },
  });

describe("capabilities", () => {
  let s: Stack;
  let p: Paired;
  before(async () => {
    s = await stack();
    p = await paired(s);
  });
  after(async () => {
    await s?.stop();
  });

  test("capabilities: a session for a harness that is broken is no_capable_node, and after a capabilities frame saying ready it is placed", async () => {
    const fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    try {
      const welcome = (await fake.hello("fake", codex("broken", { attempt: 1, next_at: new Date(Date.now() + 5000).toISOString(), last_error: "initialize timed out after 30 s" }))) as { capability_updates?: boolean };
      assert.equal(welcome.capability_updates, true, "a hello naming the feature is told updates are accepted");
      const refused = await create(s, p, "crq-caps-1");
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error, "no_capable_node");
      fake.capabilities(codex("ready", { attempt: 2, next_at: null, last_error: null }));
      const placed = await until("codex placed", async () => {
        const r = await create(s, p, `crq-caps-${Math.random()}`);
        return r.status === 200 && r;
      });
      assert.match(placed.body.session, /^session:/);
      assert.equal((await fake.job()).body.kind, "start_session", "the job reaches the same link, no reconnect");
    } finally {
      fake.close();
    }
  });

  test("capabilities: capabilities from a node replace its harness list in GET /api/nodes", async () => {
    const fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    try {
      await fake.hello("fake", codex("broken", { attempt: 0, next_at: null, last_error: null }));
      const harness = async () => ((await s.api("/api/nodes", { cookie: p.cookie })).body[0].capabilities.harnesses as { id: HarnessId; state: string; probe?: object }[]).find((h) => h.id === "codex")!;
      assert.deepEqual([(await harness()).state, (await harness()).probe], ["broken", { attempt: 0, next_at: null, last_error: null }]);
      const retrying = { attempt: 1, next_at: "2026-11-06T12:00:05.000Z", last_error: "exited: 1" };
      fake.capabilities(codex("broken", retrying));
      await until("the retrying probe", async () => JSON.stringify((await harness()).probe) === JSON.stringify(retrying));
      const fewer = { ...codex("ready", null), harnesses: codex("ready", null).harnesses.filter((h) => h.id !== "pi") };
      fake.capabilities(fewer);
      await until("the list replaced", async () => {
        const list = (await s.api("/api/nodes", { cookie: p.cookie })).body[0].capabilities.harnesses as { id: string; state: string; probe?: object }[];
        return list.length === fewer.harnesses.length && list.every((h) => h.probe === undefined) && list.find((h) => h.id === "codex")!.state === "ready";
      });
      fake.send({ t: "capabilities", capabilities: { os: 1 } });
      assert.equal((await fake.ping()), "pong", "a malformed frame is dropped and the link stays");
    } finally {
      fake.close();
    }
  });

  test("capabilities: a hello without the feature gets no capability_updates field", async () => {
    const fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    try {
      const welcome = await fake.hello("fake", FAKE_CAPABILITIES);
      assert.equal(welcome.t, "welcome");
      assert.ok(!("capability_updates" in welcome), JSON.stringify(welcome));
      assert.ok(!("budget_leases" in welcome), "nodes without leases receive no lease capability");
    } finally {
      fake.close();
    }
  });

  test("capabilities: standalone welcome explicitly negotiates budget leases without a deployment id", async () => {
    const fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    try {
      const welcome = await fake.hello("standalone-leases", { ...FAKE_CAPABILITIES, features: ["leases", "capabilities"] });
      assert.equal(welcome.t, "welcome");
      assert.equal("cp" in welcome, false, "the desktop control plane has no replication deployment id");
      assert.equal("budget_leases" in welcome && welcome.budget_leases, true, "lease support is independent of replication identity");
    } finally { fake.close(); }
  });

  test("capabilities: a capabilities frame before hello closes the link", async () => {
    const other = await claimNode(s, (await s.api("/api/pair/codes", { body: { kind: "node" }, cookie: p.cookie })).body.code, "second");
    const fake = await FakeNode.connect(s.url, other.token, other.node as NodeId);
    fake.capabilities(codex("ready", null));
    const closed = await fake.closed;
    assert.equal(closed.code, 4002);
    assert.match(closed.reason, /before hello/);
  });
});
