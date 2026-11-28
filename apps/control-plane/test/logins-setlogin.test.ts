// M5.2 W1b (docs/M5.2-PLAN.md §1.2, §1.4): the phone's SetLogin route, the node's answer or its absence,
// and LoginsOff from LOGINS_OFF. All on real workerd with a scripted node.
import type { NodeId, SetLoginRequest } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { AGENT_CAPABILITIES, FakeNode, LOGIN_CAPABILITIES, loginOffer, withLogins } from "../dev/fake-node.ts";
import { config, type Env } from "../src/env.ts";
import { claimNode, mintAndClaim, paired, sleep, stack, until, type Paired, type Stack } from "./lib.ts";

const SIGN_OUT: SetLoginRequest = { provider: "openai", action: { kind: "sign_out" } };
const CHECK: SetLoginRequest = { provider: "openai", action: { kind: "check" } };
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const path = (node: string) => `/api/nodes/${node.slice("node:".length)}/login`;

describe("SetLogin", () => {
  let s: Stack;
  let p: Paired;
  let fake: FakeNode;
  let idle: { node: string; token: string };

  const setLogin = (body: unknown, cookie = p.cookie, node = p.node) => s.api(path(node), { cookie, body });

  /** The phone's call, with the node answering it as `answer` says. */
  async function answered(req: SetLoginRequest, answer: Parameters<FakeNode["setLoginResult"]>[1]) {
    const call = setLogin(req);
    const frame = await fake.setLogin();
    fake.setLoginResult(frame.call, answer);
    return { res: await call, frame };
  }

  before(async () => {
    s = await stack({ ALETHIO_SET_LOGIN_TIMEOUT_MS: "400" });
    p = await paired(s);
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello("laptop", LOGIN_CAPABILITIES);
    const code = await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } });
    const n = await claimNode(s, code.body.code, "idle");
    idle = { node: n.node, token: n.token };
  });
  after(async () => {
    fake?.close();
    await s?.stop();
  });

  test("SetLogin needs act from the owner's device", async () => {
    const viewer = (await mintAndClaim(s, p.cookie, "viewer")).cookie;
    const denied = await setLogin(CHECK, viewer);
    assert.deepEqual([denied.status, denied.body], [403, { error: "view_only" }]);
    assert.equal((await setLogin(CHECK, "")).status, 401);
    assert.equal((await setLogin("{not json")).status, 400);
    assert.equal((await setLogin({ provider: "google", action: { kind: "check" } })).status, 400);
    assert.equal((await setLogin(CHECK, p.cookie, "node:00000000000000000000000000")).status, 404, "a node that is not enrolled");
    assert.equal(fake.frames.some((f) => f.t === "set_login"), false, "nothing reached the node");
    const desktop = (await mintAndClaim(s, p.cookie, "desktop")).cookie;
    const { res, frame } = await answered(CHECK, { kind: "ok", revoke_failed: false });
    assert.deepEqual([res.status, res.body], [200, { kind: "ok", revoke_failed: false }]);
    assert.deepEqual([frame.provider, frame.action], ["openai", { kind: "check" }]);
    assert.match(frame.call, ULID);
    const again = setLogin(CHECK, desktop);
    fake.setLoginResult((await fake.setLogin()).call, { kind: "ok", revoke_failed: false });
    assert.equal((await again).status, 200, "a desktop credential holds act");
  });

  test("a login create or SetLogin from another user's device is refused", async () => {
    const other = await stack();
    try {
      const stranger = await paired(other);
      const call = await setLogin(CHECK, stranger.cookie);
      assert.equal(call.status, 401);
      const create = await s.api("/api/sessions", {
        cookie: stranger.cookie,
        body: { client_request_id: "crq-stranger", prompt: "go", node: p.node, harness: "codex", model: "gpt-5-codex", source: { kind: "login", provider: "openai" }, repo: { provider: "node_local", node: p.node, name: "scratch" } },
      });
      assert.equal(create.status, 401);
      assert.equal(fake.frames.some((f) => f.t === "job"), false, "no job reached the node");
      assert.equal((await s.api("/api/sessions", { cookie: p.cookie })).body.length, 0);
    } finally {
      await other.stop();
    }
  });

  test("SetLogin answers the node's refusal as 409 login_unavailable", async () => {
    for (const why of ["locked", "busy", "forbidden_by_policy"] as const) {
      const { res } = await answered(SIGN_OUT, { kind: "refused", why });
      assert.deepEqual([res.status, res.body], [409, { error: "login_unavailable", provider: "openai", why }]);
    }
    const old = await fake.hello("laptop", withLogins(AGENT_CAPABILITIES, {}, false));
    assert.equal(old.t, "welcome");
    await sleep(100);
    const noFeature = await setLogin(CHECK);
    assert.deepEqual([noFeature.status, noFeature.body.why], [409, "node_too_old"], "a node whose hello does not name logins is never sent the frame");
    await fake.hello("laptop", LOGIN_CAPABILITIES);
  });

  test("a Claude SetLogin goes only to a node that names logins_anthropic", async () => {
    const before = fake.frames.filter((x) => x.t === "set_login").length;
    const r = await setLogin({ provider: "anthropic", action: { kind: "check" } });
    assert.deepEqual([r.status, r.body], [409, { error: "login_unavailable", provider: "anthropic", why: "node_too_old" }]);
    await sleep(100);
    assert.equal(fake.frames.filter((x) => x.t === "set_login").length, before, "the frame was never sent");
  });

  test("a sign-out answered ok with revoke_failed reaches the phone as 200 with revoke_failed", async () => {
    const { res, frame } = await answered(SIGN_OUT, { kind: "ok", revoke_failed: true });
    assert.deepEqual([res.status, res.body], [200, { kind: "ok", revoke_failed: true }]);
    assert.deepEqual(frame.action, { kind: "sign_out" });
  });

  test("SetLogin to an offline node, or one whose socket closes first, answers 503 node_offline and is not retried", async () => {
    const never = await setLogin(CHECK, p.cookie, idle.node);
    assert.deepEqual([never.status, never.body], [503, { error: "node_offline" }], "a node that is not connected");

    const closing = FakeNode.connect(s.url, idle.token, idle.node as NodeId);
    const gone = await closing;
    await gone.hello("idle", LOGIN_CAPABILITIES);
    const pending = setLogin(CHECK, p.cookie, idle.node);
    const sent = await gone.setLogin();
    assert.match(sent.call, ULID);
    gone.close();
    const lost = await pending;
    assert.deepEqual([lost.status, lost.body], [503, { error: "node_offline" }], "the socket closed before the result");

    const back = await FakeNode.connect(s.url, idle.token, idle.node as NodeId);
    await back.hello("idle", LOGIN_CAPABILITIES);
    await sleep(500);
    assert.equal(back.frames.filter((f) => f.t === "set_login").length, 0, "the control plane did not send it again");
    back.close();
  });

  test("SetLogin with no result within 60 s answers 504 node_timeout", async () => {
    assert.equal(config({} as Env).setLoginTimeoutMs, 60_000, "the deployed wait is 60 s; this stack shortens it to 400 ms");
    const call = setLogin(CHECK);
    const frame = await fake.setLogin();
    const timed = await call;
    assert.deepEqual([timed.status, timed.body], [504, { error: "node_timeout" }]);
    fake.setLoginResult(frame.call, { kind: "ok", revoke_failed: false });
    await sleep(100);
    const next = await answered(CHECK, { kind: "ok", revoke_failed: false });
    assert.equal(next.res.status, 200, "a late answer harmed nothing");
  });
});

describe("LoginsOff", () => {
  let s: Stack;
  let p: Paired;
  const fakes: FakeNode[] = [];

  before(async () => {
    s = await stack({ LOGINS_OFF: "openai" });
    p = await paired(s);
  });
  after(async () => {
    for (const f of fakes) f.close();
    await s?.stop();
  });

  test("LOGINS_OFF reaches every node at hello and on change", async () => {
    const code = await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } });
    const second = await claimNode(s, code.body.code, "second");
    const third = await claimNode(s, (await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } })).body.code, "old");
    const links: [string, string, ReturnType<typeof withLogins>][] = [
      [p.node, p.token, LOGIN_CAPABILITIES],
      [second.node, second.token, withLogins(AGENT_CAPABILITIES, { codex: [loginOffer("signed_out")] })],
      [third.node, third.token, AGENT_CAPABILITIES],
    ];
    const connect = async () => {
      for (const f of fakes.splice(0)) f.close();
      for (const [node, token, caps] of links) {
        const f = await FakeNode.connect(s.url, token, node as NodeId);
        await f.hello(node, caps);
        fakes.push(f);
      }
    };
    await connect();
    const [a, b, old] = fakes as [FakeNode, FakeNode, FakeNode];
    assert.deepEqual((await a.loginsOff()).providers, ["openai"]);
    assert.deepEqual((await b.loginsOff()).providers, ["openai"]);
    await sleep(200);
    assert.equal(old.frames.some((f) => f.t === "logins_off"), false, "a node that does not name logins is not sent the frame");

    s.env.LOGINS_OFF = "";
    await s.restart();
    await connect();
    assert.deepEqual((await fakes[0]!.loginsOff()).providers, [], "an empty list restores the offers");
    assert.deepEqual((await fakes[1]!.loginsOff()).providers, []);

    s.env.LOGINS_OFF = "openai,nonsense";
    await s.restart();
    await connect();
    assert.deepEqual((await fakes[0]!.loginsOff()).providers, ["openai"], "only providers in the closed set");
    await until("the frame once per welcome", () => fakes[0]!.frames.filter((f) => f.t === "logins_off").length === 1);

    s.env.LOGINS_OFF = "openai,anthropic";
    await s.restart();
    links[1]![2] = { ...links[1]![2], features: [...(links[1]![2].features ?? []), "logins_anthropic"] };
    await connect();
    assert.deepEqual((await fakes[0]!.loginsOff()).providers, ["openai"], "a node without logins_anthropic never reads anthropic");
    assert.deepEqual((await fakes[1]!.loginsOff()).providers, ["openai", "anthropic"]);
  });
});
