// Login links (docs/M4-PLAN.md §1.11) on real workerd: a ticket minted on one deployment opens a
// replica without writing a captured row, works once, expires, opens only the deployment it names,
// and dies with its device, as does the cookie it set.
import { jcs } from "@alethio/protocol";
import assert from "node:assert/strict";
import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { claimDevice, freePort, stack, until, writeSqlite, type Stack } from "./lib.ts";
import { deployment, role, type Deployment } from "./repl-stack.ts";

const SEAL = "seal-key-for-links-test-0123456789ab";

/** A ticket signed as the control plane signs one, for claims the control plane would never mint. */
function forge(claims: object, info = "alethio login link v1"): string {
  const key = Buffer.from(hkdfSync("sha256", SEAL, Buffer.alloc(0), info, 32));
  const body = Buffer.from(jcs(claims));
  return `${body.toString("base64url")}.${createHmac("sha256", key).update(body).digest("base64url")}`;
}

async function call(url: string, path: string, o: { body?: unknown; cookie?: string; origin?: string } = {}) {
  const headers: Record<string, string> = { ...(o.cookie ? { cookie: o.cookie } : {}) };
  if (o.body !== undefined) {
    headers["content-type"] = "application/json";
    headers.origin = o.origin ?? url;
  }
  const r = await fetch(`${url}${path}`, { method: o.body === undefined ? "GET" : "POST", headers, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) });
  const text = await r.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON.
  }
  return { status: r.status, body, cookie: r.headers.get("set-cookie")?.split(";")[0] ?? null };
}

const ticketOf = (link: string) => link.slice(link.indexOf("#login=") + "#login=".length);

describe("links on one deployment", () => {
  let s: Stack;
  let cookie: string;
  let device: string;
  const mintLink = async (cp = "local") => call(s.url, "/api/me/links", { body: { cp }, cookie });

  before(async () => {
    const port = await freePort();
    s = await stack(port, { ALETHIO_SEAL_KEY: SEAL, ALETHIO_CP_ID: "local", ALETHIO_CP_INDEX: "1", ALETHIO_CP_URL: `http://127.0.0.1:${port}` });
    const d = await claimDevice(s);
    cookie = d.cookie;
    device = d.device;
  });
  after(async () => {
    await s?.stop();
  });

  test("links: a link opens this deployment once and sets a working cookie", async () => {
    const m = await mintLink();
    assert.equal(m.status, 200, JSON.stringify(m.body));
    assert.ok(m.body.link.startsWith(`${s.url}/#login=`));
    assert.ok(Date.parse(m.body.expires_at) - Date.now() <= 120_000);
    const login = await call(s.url, "/api/login", { body: { ticket: ticketOf(m.body.link) } });
    assert.equal(login.status, 204, JSON.stringify(login.body));
    const me = await call(s.url, "/api/me", { cookie: login.cookie! });
    assert.deepEqual([me.status, me.body.device], [200, device]);
  });

  test("links: a ticket used twice is 401 used", async () => {
    const t = ticketOf((await mintLink()).body.link);
    assert.equal((await call(s.url, "/api/login", { body: { ticket: t } })).status, 204);
    const again = await call(s.url, "/api/login", { body: { ticket: t } });
    assert.deepEqual([again.status, again.body.error], [401, "used"]);
  });

  test("links: a ticket after 120 s is 401 expired", async () => {
    const t = forge({ v: 1, device, cp: "local", exp: Math.floor(Date.now() / 1000) - 1, nonce: randomBytes(16).toString("hex") });
    const r = await call(s.url, "/api/login", { body: { ticket: t } });
    assert.deepEqual([r.status, r.body.error], [401, "expired"]);
  });

  test("links: a ticket for cf on local is 401 wrong_deployment", async () => {
    const t = forge({ v: 1, device, cp: "cf", exp: Math.floor(Date.now() / 1000) + 120, nonce: randomBytes(16).toString("hex") });
    const r = await call(s.url, "/api/login", { body: { ticket: t } });
    assert.deepEqual([r.status, r.body.error], [401, "wrong_deployment"]);
  });

  test("links: a forged or tampered ticket is 401, and a link to a deployment outside the set is 404", async () => {
    const t = ticketOf((await mintLink()).body.link);
    const [body, mac] = t.split(".");
    const tampered = `${Buffer.from(Buffer.from(body!, "base64url").toString().replace("local", "locaL")).toString("base64url")}.${mac}`;
    assert.equal((await call(s.url, "/api/login", { body: { ticket: tampered } })).body.error, "unauthorized");
    assert.equal((await call(s.url, "/api/login", { body: { ticket: forge({ v: 1, device, cp: "local", exp: 9e9, nonce: "a" }, "alethio cookie v1") } })).status, 401, "a cookie is not a ticket");
    assert.equal((await mintLink("elsewhere")).status, 404);
  });

  test("links: a revoked device's ticket and cookie are 401", async () => {
    const ticket = ticketOf((await mintLink()).body.link);
    const login = await call(s.url, "/api/login", { body: { ticket: ticketOf((await mintLink()).body.link) } });
    assert.equal(login.status, 204);
    await s.wd.kill();
    writeSqlite(s.data, "UserDO", [`UPDATE devices SET revoked_at = '2026-11-05T00:00:00Z' WHERE device_id = '${device}'`], "SELECT 1 FROM sqlite_master WHERE name = 'devices'");
    await s.restart();
    const r = await call(s.url, "/api/login", { body: { ticket } });
    assert.deepEqual([r.status, r.body.error], [401, "revoked"]);
    assert.equal((await call(s.url, "/api/me", { cookie: login.cookie! })).status, 401);
  });
});

describe("links on a replica", () => {
  let L: Deployment;
  let R: Deployment;
  let cookie: string;

  before(async () => {
    L = await deployment(await freePort(), "local", 1, { ALETHIO_SEAL_KEY: SEAL });
    R = await deployment(await freePort(), "cf", 2, { ALETHIO_SEAL_KEY: SEAL });
    const claim = await call(L.url, "/api/pair/claim", { body: { code: L.codes.device, kind: "device", name: "phone" } });
    cookie = claim.cookie!;
    const rep = await call(L.url, "/api/replication/deployments", { body: { url: R.url, sync: null, client_request_id: "links-rep" }, cookie });
    assert.equal(rep.status, 200, JSON.stringify(rep.body));
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  test("links: login link works on a replica and writes no captured row", async () => {
    await until(
      "cf caught up",
      async () => {
        const st = (await call(L.url, "/api/replication", { cookie })).body;
        return st.deployments?.length > 1 && st.deployments.every((d: { lag_entries: number }) => d.lag_entries === 0);
      },
      40_000,
    );
    const m = await call(L.url, "/api/me/links", { body: { cp: "cf" }, cookie });
    assert.equal(m.status, 200, JSON.stringify(m.body));
    assert.ok(m.body.link.startsWith(`${R.url}/#login=`));
    const tip = (await role(R, "UserDO", "user:default")).tip;
    const login = await call(R.url, "/api/login", { body: { ticket: ticketOf(m.body.link) } });
    assert.equal(login.status, 204, JSON.stringify(login.body));
    const sessions = await call(R.url, "/api/sessions", { cookie: login.cookie! });
    assert.equal(sessions.status, 200, "the replica serves reads to the new cookie");
    const replicaRole = await role(R, "UserDO", "user:default");
    assert.equal(replicaRole.role, "replica");
    assert.deepEqual(replicaRole.tip, tip, "no entry was cut on the replica");
    const write = await call(R.url, "/api/sessions", { body: { client_request_id: "x" }, cookie: login.cookie! });
    assert.equal(write.status, 409, "writes on the replica are read_only");
    assert.equal((await call(R.url, "/api/login", { body: { ticket: ticketOf(m.body.link) } })).body.error, "used");
  });
});
