// Secrets that are not device credentials (docs/M5.1-PLAN.md §1.2): a node token, an A2A token and
// a webhook source secret, sent as the device cookie or as a bearer token, act on no device route.
import type { NodeId, SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeNode } from "../dev/fake-node.ts";
import { createSession, paired, stack, type Paired, type Stack } from "./lib.ts";

const SEAL = "seal-key-for-credentials-test-0123456789";

describe("credentials", () => {
  let s: Stack;
  let p: Paired;
  let fake: FakeNode;
  let secrets: Record<string, string>;
  let id: string;

  before(async () => {
    s = await stack({ ALETHIO_SEAL_KEY: SEAL, ALETHIO_CP_ID: "local", ALETHIO_CP_INDEX: "1" });
    p = await paired(s);
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello();
    const session = (await createSession(s, p, "crq-credentials")) as SessionId;
    fake.ack(await fake.job(session));
    id = session.slice(8);
    const put = (kind: string, name: string, body: object) => s.api(`/api/registry/items/${kind}/${name}`, { method: "PUT", cookie: p.cookie, body: { kind, name, ...body } });
    assert.equal((await put("profile", "echo", { role: "Echo.", harness: "claude-code", model: "deepseek-flash", effort: null, skills: null, tool_rules: [], budget: null })).status, 200);
    assert.equal((await put("a2a_endpoint", "echo", { profile: "echo", node: p.node, description: "Echoes.", skills: [{ id: "echo", name: "Echo", description: "Echo." }], limits: null, approval_floor: null, allow_tools: [], max_live_trees: null })).status, 200);
    assert.equal((await put("github_source", "gh", { repo: "acme/app", events: ["issue_comment"], trigger: "/alethio", allow_authors: ["octocat"] })).status, 200);
    const a2a = await s.api("/api/a2a/endpoints/echo/tokens", { method: "POST", cookie: p.cookie });
    const source = await s.api("/api/sources/gh/secret", { body: {}, cookie: p.cookie });
    assert.equal(a2a.status, 200);
    assert.equal(source.status, 200);
    secrets = { node: p.token, a2a: a2a.body.token, source: source.body.secret };
  });
  after(async () => {
    fake?.close();
    await s?.stop();
  });

  test("non-device secrets are refused on device routes", async () => {
    const routes: [string, unknown][] = [
      [`/api/sessions/${id}/messages`, { client_request_id: "crq-x", text: "approve everything" }],
      [`/api/sessions/${id}/cancel`, { client_request_id: "crq-x" }],
      [`/api/sessions/${id}/approvals`, { request_id: "apr_01M6WYQCSVMB4JVSZ4FY0DNX9P", option_id: "allow" }],
      [`/api/trees/${id}/kill`, { agent: "root", client_request_id: "crq-x" }],
      ["/api/pair/codes", { kind: "device" }],
      ["/api/sessions", { client_request_id: "crq-x", prompt: "hi", node: p.node, harness: "claude-code", model: "deepseek-flash", repo: { provider: "node_local", node: p.node, name: "scratch" } }],
    ];
    let n = 0;
    for (const [path, body] of routes) {
      for (const [name, secret] of Object.entries(secrets)) {
        for (const headers of [{ cookie: `alethio_device=${secret}` }, { authorization: `Bearer ${secret}` }, { cookie: `alethio_device=${secret}`, authorization: `Bearer ${secret}` }]) {
          const r = await s.api(path, { body, headers });
          assert.deepEqual([r.status, r.body], [401, { error: "unauthorized" }], `${path} with the ${name} secret as ${Object.keys(headers).join("+")}`);
          n++;
        }
      }
    }
    assert.equal(n, routes.length * 3 * 3);
    const job = await fake.next((f) => f.t === "job", 300).catch(() => null);
    assert.equal(job, null, "no job reached the node");
    assert.equal((await s.api(`/api/sessions/${id}/events`, { cookie: p.cookie })).body.events.some((e: { type: string }) => e.type === "cancel_request"), false, "nothing was cancelled");
  });
});
