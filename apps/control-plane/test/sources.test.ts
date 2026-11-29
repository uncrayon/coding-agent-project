// GitHub as a Source (docs/M4-PLAN.md §1.9) on real workerd: signed deliveries open work items,
// everything else is refused or ignored and stores nothing, the minted secret is never at rest in
// the clear, and a replica promoted by a hand-off verifies the same source with the shared seal key.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { claimDevice, stack, until, type Stack } from "./lib.ts";
import { deployment, role, type Deployment } from "./repl-stack.ts";

const SEAL = "seal-key-for-sources-test-0123456789";
const SOURCE = { kind: "github_source", name: "gh", repo: "acme/app", events: ["issue_comment", "pull_request_review_comment"], trigger: "/alethio", allow_authors: ["octocat"] };

const issueComment = (o: { action?: string; repo?: string; body?: string; login?: string } = {}) => ({
  action: o.action ?? "created",
  repository: { full_name: o.repo ?? "acme/app" },
  issue: { number: 7, title: "The parser drops tabs" },
  comment: { body: o.body ?? "/alethio fix the tab handling", html_url: "https://github.com/acme/app/issues/7#issuecomment-1", user: { login: o.login ?? "octocat" } },
});

interface Target {
  url: string;
  origin: string;
}

async function call(t: Target, path: string, o: { method?: string; body?: unknown; cookie?: string } = {}) {
  const method = o.method ?? (o.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { ...(o.cookie ? { cookie: o.cookie } : {}), ...(method !== "GET" ? { origin: t.origin } : {}) };
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`${t.url}${path}`, { method, headers, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) });
  const text = await r.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON.
  }
  return { status: r.status, body };
}

/** A delivery as GitHub sends it: the raw body, its event and delivery id, and the HMAC of exactly those bytes. */
async function deliver(t: Target, payload: unknown, secret: string, o: { event?: string; delivery?: string; signature?: string } = {}) {
  const raw = Buffer.from(JSON.stringify(payload));
  const sig = o.signature ?? `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
  const r = await fetch(`${t.url}/hooks/github/gh`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": o.event ?? "issue_comment", "x-github-delivery": o.delivery ?? randomUUID(), "x-hub-signature-256": sig },
    body: raw,
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

async function setUp(t: Target, cookie: string): Promise<string> {
  const put = await call(t, "/api/registry/items/github_source/gh", { method: "PUT", body: SOURCE, cookie });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const minted = await call(t, "/api/sources/gh/secret", { body: {}, cookie });
  assert.equal(minted.status, 200, JSON.stringify(minted.body));
  return minted.body.secret;
}

describe("sources on one deployment", () => {
  let s: Stack;
  let cookie: string;
  let secret: string;
  const items = async () => (await call(s, "/api/work-items", { cookie })).body as { id: string; body: string; number: number; state: string; author: string }[];

  before(async () => {
    s = await stack({ ALETHIO_SEAL_KEY: SEAL, ALETHIO_CP_ID: "local", ALETHIO_CP_INDEX: "1" });
    cookie = (await claimDevice(s)).cookie;
    secret = await setUp(s, cookie);
  });
  after(async () => {
    await s?.stop();
  });

  test("sources: valid signature opens a work item", async () => {
    const r = await deliver(s, issueComment(), secret);
    assert.equal(r.status, 202);
    assert.equal(r.body.accepted, true);
    const [item] = await items();
    assert.deepEqual([item!.id, item!.number, item!.author, item!.body, item!.state], [r.body.work_item, 7, "octocat", "fix the tab handling", "open"]);
    const review = await deliver(s, { ...issueComment(), issue: undefined, pull_request: { number: 9, title: "Tabs" } }, secret, { event: "pull_request_review_comment" });
    assert.equal(review.body.accepted, true);
  });

  test("sources: wrong signature 401 and nothing stored", async () => {
    const before_ = (await items()).length;
    const r = await deliver(s, issueComment(), secret, { signature: `sha256=${"0".repeat(64)}` });
    assert.equal(r.status, 401);
    const other = await deliver(s, issueComment(), "another-secret");
    assert.equal(other.status, 401);
    assert.equal((await items()).length, before_);
  });

  test("sources: replayed delivery is duplicate", async () => {
    const delivery = randomUUID();
    assert.equal((await deliver(s, issueComment(), secret, { delivery })).body.accepted, true);
    const n = (await items()).length;
    assert.deepEqual((await deliver(s, issueComment(), secret, { delivery })).body, { accepted: false, ignored: "duplicate" });
    assert.equal((await items()).length, n);
  });

  test("sources: action edited ignored", async () => {
    assert.deepEqual((await deliver(s, issueComment({ action: "edited" }), secret)).body, { accepted: false, ignored: "action" });
  });
  test("sources: other repo ignored", async () => {
    assert.deepEqual((await deliver(s, issueComment({ repo: "acme/other" }), secret)).body, { accepted: false, ignored: "repo" });
  });
  test("sources: no trigger ignored", async () => {
    assert.deepEqual((await deliver(s, issueComment({ body: "please fix" }), secret)).body, { accepted: false, ignored: "trigger" });
  });
  test("sources: author not allowed ignored", async () => {
    assert.deepEqual((await deliver(s, issueComment({ login: "mallory" }), secret)).body, { accepted: false, ignored: "author" });
  });
  test("sources: an event the source does not list is ignored", async () => {
    assert.deepEqual((await deliver(s, issueComment(), secret, { event: "push" })).body, { accepted: false, ignored: "event" });
  });

  test("sources: body over 1 MiB 413", async () => {
    const n = (await items()).length;
    const over = (1 << 20) + 1;
    // The route answers 413 on the declared length before reading the body, then closes the
    // connection, so uploading the body races that close. Declare it and send none.
    const declared = await new Promise<number>((resolve, reject) => {
      const req = request(`${s.url}/hooks/github/gh`, { method: "POST", headers: { "content-type": "application/json", "content-length": over, "x-github-event": "issue_comment", "x-github-delivery": randomUUID(), "x-hub-signature-256": "sha256=00" } });
      req.on("response", (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
        req.destroy();
      });
      req.on("error", reject);
      req.flushHeaders();
    });
    assert.equal(declared, 413, "a declared length over 1 MiB");
    const chunked = new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(over).fill(0x20)), c.close()) });
    const r = await fetch(`${s.url}/hooks/github/gh`, { method: "POST", headers: { "content-type": "application/json", "x-github-event": "issue_comment", "x-github-delivery": randomUUID(), "x-hub-signature-256": "sha256=00" }, body: chunked, duplex: "half" } as RequestInit);
    await r.text();
    assert.equal(r.status, 413, "a chunked body over 1 MiB, with no declared length");
    assert.equal((await items()).length, n);
  });

  test("sources: dismiss marks the work item dismissed", async () => {
    const [first] = await items();
    const r = await call(s, `/api/work-items/${first!.id}/dismiss`, { body: {}, cookie });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.state, "dismissed");
  });

  test("sources: the source secret is not in the UserDO SQLite file in any encoding (raw, hex, base64)", async () => {
    await s.restart();
    const dir = join(s.data, "control-plane-UserDO");
    const bytes = Buffer.concat(readdirSync(dir).map((f) => readFileSync(join(dir, f))));
    const forms = { raw: secret, hex: Buffer.from(secret).toString("hex"), base64: Buffer.from(secret).toString("base64"), base64url: Buffer.from(secret).toString("base64url") };
    for (const [name, form] of Object.entries(forms)) assert.equal(bytes.includes(Buffer.from(form)), false, `the ${name} form is on disk`);
    assert.ok(s.sql("UserDO", "SELECT name FROM source_secrets").length === 1, "the sealed row is there");
  });
});

describe("sources across a hand-off", () => {
  let L: Deployment;
  let R: Deployment;
  let cookie: string;
  let secret: string;

  before(async () => {
    L = await deployment("local", 1, { ALETHIO_SEAL_KEY: SEAL });
    R = await deployment("cf", 2, { ALETHIO_SEAL_KEY: SEAL });
    const claim = await fetch(`${L.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: L.url }, body: JSON.stringify({ code: L.codes.device, kind: "device", name: "phone" }) });
    cookie = claim.headers.get("set-cookie")!.split(";")[0]!;
    const l = { url: L.url, origin: L.url };
    secret = await setUp(l, cookie);
    const rep = await call(l, "/api/replication/deployments", { body: { url: R.url, sync: null, client_request_id: "src-rep" }, cookie });
    assert.equal(rep.status, 200, JSON.stringify(rep.body));
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  test("sources: a promoted replica with the same seal key verifies the webhook", async () => {
    const l = { url: L.url, origin: L.url };
    const r = { url: R.url, origin: R.url };
    await until("cf caught up", async () => {
      const st = (await call(l, "/api/replication", { cookie })).body;
      return st.deployments?.length > 1 && st.deployments.every((d: { lag_entries: number }) => d.lag_entries === 0);
    }, 40_000);
    const h = await call(l, "/api/replication/handoff", { body: { to: "cf", client_request_id: "src-h" }, cookie });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    await until("UserDO primary on cf", async () => (await role(R, "UserDO", "user:default")).role === "primary", 40_000);
    const out = await deliver(r, issueComment(), secret);
    assert.equal(out.status, 202, JSON.stringify(out.body));
    assert.equal(out.body.accepted, true);
    assert.equal((await deliver(l, issueComment(), secret)).status, 409, "the old primary is a replica now");
  });
});
