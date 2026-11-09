// What a view credential can read (docs/M5-PLAN.md §3): with every kind of secret seeded, no read
// response and no frame of the session stream carries one, in any common encoding. A route that
// leaked one would have to move past read.
import type { NodeId, SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { FakeNode } from "../dev/fake-node.ts";
import { isDevice } from "../src/scope.ts";
import { claimDevice, claimViewer, createSession, events, paired, stack, type Paired, type Stack } from "./lib.ts";
import { entries, loadIndex, samplePaths } from "./routes.ts";

const SEAL = "seal-key-sentinel-test-0123456789abcdef";
const REPL = "repl-secret-sentinel-test-0123456789abcdef";
const STREAM_MS = 5_000;

const isHex = (v: string) => /^[0-9a-f]+$/i.test(v) && v.length % 2 === 0;

/** The forms a secret could take in a response: raw, hex, base64 and base64url of its text, and of its bytes when it is hex. */
function forms(secret: string): string[] {
  const text = Buffer.from(secret);
  const out = [secret, text.toString("hex"), text.toString("base64"), text.toString("base64url")];
  if (isHex(secret)) out.push(Buffer.from(secret, "hex").toString("base64"), Buffer.from(secret, "hex").toString("base64url"));
  return out.map((f) => f.replace(/=+$/, ""));
}

function leaks(haystack: string, secrets: Record<string, string>): string[] {
  const lower = haystack.toLowerCase();
  return Object.entries(secrets).flatMap(([name, secret]) =>
    forms(secret)
      .filter((f) => (isHex(f) ? lower.includes(f.toLowerCase()) : haystack.includes(f)))
      .map((f) => `${name} as ${f.slice(0, 12)}…`),
  );
}

function streamFrames(s: Stack, path: string, cookie: string, ms: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const frames: string[] = [];
    const ws = new WebSocket(`${s.url.replace(/^http/, "ws")}${path}`, { headers: { cookie, origin: s.origin } } as never);
    const timer = setTimeout(() => {
      ws.close();
      resolve(frames);
    }, ms);
    ws.addEventListener("message", (e) => frames.push(String(e.data)));
    ws.addEventListener("close", (e) => {
      clearTimeout(timer);
      if (frames.length === 0) reject(new Error(`stream closed ${e.code} before any frame`));
      else resolve(frames);
    });
  });
}

describe("sentinel", () => {
  let s: Stack;
  let p: Paired;
  let viewer: string;
  let fake: FakeNode;
  let session: SessionId;
  const secrets: Record<string, string> = { seal_key: SEAL, repl_secret: REPL };

  before(async () => {
    s = await stack({ ALETHIO_SEAL_KEY: SEAL, ALETHIO_REPL_SECRET: REPL, ALETHIO_CP_ID: "local", ALETHIO_CP_INDEX: "1" });
    secrets.device_bootstrap_code = s.codes.device;
    secrets.viewer_bootstrap_code = s.codes.viewer;
    secrets.node_bootstrap_code = s.codes.node;
    p = await paired(s);
    secrets.node_token = p.token;
    secrets.phone_cookie = p.cookie.split("=")[1]!;
    viewer = (await claimViewer(s)).cookie;
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello();

    const put = (kind: string, name: string, body: object) => s.api(`/api/registry/items/${kind}/${name}`, { method: "PUT", cookie: p.cookie, body: { kind, name, ...body } });
    assert.equal((await put("profile", "echo", { role: "Echo.", harness: "claude-code", model: "deepseek-flash", effort: null, skills: null, tool_rules: [], budget: null })).status, 200);
    assert.equal((await put("a2a_endpoint", "echo", { profile: "echo", node: p.node, description: "Echoes.", skills: [{ id: "echo", name: "Echo", description: "Echo." }], limits: null, approval_floor: null, allow_tools: [], max_live_trees: null })).status, 200);
    secrets.a2a_token = (await s.api("/api/a2a/endpoints/echo/tokens", { method: "POST", cookie: p.cookie })).body.token;
    const source = { repo: "acme/app", events: ["issue_comment"], trigger: "/alethio", allow_authors: ["octocat"] };
    assert.equal((await put("github_source", "gh", source)).status, 200);
    const sourceSecret: string = (await s.api("/api/sources/gh/secret", { body: {}, cookie: p.cookie })).body.secret;
    secrets.source_secret = sourceSecret;
    const raw = Buffer.from(JSON.stringify({ action: "created", repository: { full_name: "acme/app" }, issue: { number: 7, title: "Tabs" }, comment: { body: "/alethio do it", html_url: "https://github.com/acme/app/issues/7#issuecomment-1", user: { login: "octocat" } } }));
    const hook = await fetch(`${s.url}/hooks/github/gh`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "issue_comment", "x-github-delivery": randomUUID(), "x-hub-signature-256": `sha256=${createHmac("sha256", sourceSecret).update(raw).digest("hex")}` },
      body: raw,
    });
    secrets.webhook_signature = createHmac("sha256", sourceSecret).update(raw).digest("hex");
    assert.equal(hook.status, 202, `the webhook is accepted: ${await hook.text()}`);

    const minted = await s.api("/api/pair/codes", { body: { kind: "device" }, cookie: p.cookie });
    secrets.pairing_code = minted.body.code;
    secrets.pairing_ticket = minted.body.link.split(".").at(-1);
    const id = minted.body.code.slice(0, 4);
    const row = s.sql<{ hash: string; salt: string }>("UserDO", `SELECT hash, salt FROM pairing_codes WHERE id = '${id}'`)[0]!;
    secrets.pairing_hash = row.hash;
    secrets.pairing_salt = row.salt;
    assert.ok(leaks(JSON.stringify(minted.body), secrets).some((l) => l.startsWith("pairing_code")), "the scan finds a code where one is");
    assert.ok(leaks(Buffer.from(secrets.node_token).toString("base64"), secrets).length > 0, "the scan finds base64");

    const link = (await s.api("/api/me/links", { body: { cp: "local" }, cookie: p.cookie })).body.link as string;
    secrets.login_ticket = link.slice(link.indexOf("#login=") + "#login=".length);
    const login = await s.api("/api/login", { body: { ticket: secrets.login_ticket } });
    assert.equal(login.status, 204, "the login link is used once");
    secrets.login_cookie = login.headers.get("set-cookie")!.split(";")[0]!.split("=")[1]!;
    secrets.login_nonce = s.sql<{ nonce: string }>("UserDO", "SELECT nonce FROM login_nonces")[0]!.nonce;

    session = (await createSession(s, p, "crq-sentinel")) as SessionId;
    fake.ack(await fake.job(session));
    await fake.emit(session, [
      { type: "status", payload: { state: "starting" } },
      { type: "status", payload: { state: "running" } },
      { type: "message_chunk", payload: { channel: "answer", text: "hello", parts: 1, meta: [null] } },
    ]);
    for (const [name, v] of Object.entries(secrets)) assert.ok(typeof v === "string" && v.length >= 12, `${name} is seeded`);
  });
  after(async () => {
    fake?.close();
    await s?.stop();
  });

  test("sentinel: no read response body or header and no stream frame of the first 5 s carries a seeded secret", async () => {
    const eid = (await events(s, p, session)).at(-1).eid as string;
    const version = (await s.api("/api/registry", { cookie: p.cookie })).body.version as number;
    assert.equal((await s.api("/api/repos/a", { method: "PUT", body: {}, cookie: p.cookie })).status, 200);
    const values = { "[0-7][0-9A-HJKMNP-TV-Z]{25}": session.slice("session:".length), ".+": encodeURIComponent(eid), "\\d{1,15}": String(version), "[a-z][a-z0-9-]{0,31}": "a" };
    const view = entries(await loadIndex()).filter((e) => isDevice(e.auth) && e.auth.device === "read" && e.method === "GET");
    let read = 0;
    for (const e of view) {
      for (const path of samplePaths(e.path, values)) {
        if (path.endsWith("/stream")) {
          const frames = await streamFrames(s, `${path}?after=0`, viewer, STREAM_MS);
          assert.ok(frames.length > 0, "the stream sent frames");
          assert.deepEqual(leaks(frames.join("\n"), secrets), [], `${path} frames`);
          continue;
        }
        const r = await fetch(`${s.url}${path}`, { headers: { cookie: viewer } });
        const text = await r.text();
        assert.ok(r.ok, `${path}: ${r.status}`);
        read++;
        assert.deepEqual(leaks(text, secrets), [], `${path} body`);
        assert.deepEqual(leaks([...r.headers].map(([k, v]) => `${k}: ${v}`).join("\n"), secrets), [], `${path} headers`);
      }
    }
    assert.ok(read >= 12, `read ${read} read responses`);
    const items = (await (await fetch(`${s.url}/api/work-items`, { headers: { cookie: viewer } })).json()) as unknown[];
    assert.equal(items.length, 1, "the work item the webhook made is visible, without its secret");
  });
});

describe("sentinel without a seal key", () => {
  let s: Stack;
  before(async () => {
    s = await stack();
  });
  after(async () => {
    await s?.stop();
  });

  test("sentinel: with no seal key, POST /api/me/links is 404, /api/login is 400, and a dotted cookie is 401", async () => {
    const { cookie } = await claimDevice(s);
    assert.equal((await s.api("/api/me/links", { body: { cp: "local" }, cookie })).status, 404);
    assert.equal((await s.api("/api/login", { body: { ticket: "a.b" } })).status, 400);
    assert.equal((await s.api("/api/me", { cookie: "alethio_device=a.b" })).status, 401);
    assert.equal((await s.api("/api/me", { cookie: `${cookie}.x` })).status, 401);
  });
});
