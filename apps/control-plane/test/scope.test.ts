// Device scope over the real route table (docs/M5-PLAN.md §1.2, docs/M5.1-PLAN.md §1.2): the table
// is the only dispatch, a viewer reaches only `read` routes, and a phone keeps everything it had in M4.
// permissions.test.ts walks every kind against every permission.
import type { NodeId, SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeNode } from "../dev/fake-node.ts";
import { isDevice } from "../src/scope.ts";
import { claimDevice, claimViewer, createSession, events, paired, stack, type Paired, type Res, type Stack } from "./lib.ts";
import { entries, loadIndex, samplePaths, type Entry, type IndexModule } from "./routes.ts";

const ULID = "[0-7][0-9A-HJKMNP-TV-Z]{25}";
/** Errors a phone may get for a sample path with an empty body: the request or the deployment is wrong, not the caller. */
const VALIDATION = new Set(["bad_request", "bad_item", "not_found", "name_taken", "not_allowed", "too_large", "unsupported_verdict", "bad_limits"]);

const isFallback = (r: Res) => r.status === 404 && r.body === "not found";
const method = (e: Entry) => (e.method === "*" ? "POST" : e.method);

function stream(s: Stack, path: string, cookie: string): Promise<{ opened: boolean; code?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${s.url.replace(/^http/, "ws")}${path}`, { headers: { cookie, origin: s.origin } } as never);
    ws.addEventListener("open", () => {
      ws.close();
      resolve({ opened: true });
    });
    ws.addEventListener("close", (e) => resolve({ opened: false, code: e.code }));
    ws.addEventListener("error", () => resolve({ opened: false }));
  });
}

describe("scope", () => {
  let index: IndexModule;
  let table: Entry[];
  let s: Stack;
  let p: Paired;
  let viewer: string;
  let fake: FakeNode;
  let values: Record<string, string>;

  before(async () => {
    index = await loadIndex();
    table = entries(index);
    s = await stack();
    p = await paired(s);
    viewer = (await claimViewer(s)).cookie;
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello();
    const session = (await createSession(s, p, "crq-scope")) as SessionId;
    fake.ack(await fake.job(session));
    await fake.emit(session, [{ type: "status", payload: { state: "starting" } }]);
    assert.equal((await s.api("/api/repos/a", { method: "PUT", body: {}, cookie: p.cookie })).status, 200);
    const eid = (await events(s, p, session)).at(-1).eid as string;
    const version = (await s.api("/api/registry", { cookie: p.cookie })).body.version as number;
    values = { [ULID]: session.slice("session:".length), ".+": encodeURIComponent(eid), "\\d{1,15}": String(version), "[a-z][a-z0-9-]{0,31}": "a" };
  });
  after(async () => {
    fake?.close();
    await s?.stop();
  });

  test("scope: every entry point is a ROUTES entry, and an unknown path under a reserved prefix is a plain 404", async () => {
    for (const former of ["/repl/_/hello", "/repl/UserDO/user%3Adefault/status", "/admin/wipe", "/a2a/x", "/a2a/x/", "/a2a/x/.well-known/agent-card.json"]) {
      assert.ok(table.some((e) => e.path.test(former)), `${former} has a table entry`);
    }
    for (const e of table) {
      for (const path of samplePaths(e.path)) {
        const r = await s.api(path, { method: method(e), ...(method(e) === "GET" ? {} : { body: {} }) });
        assert.ok(!isFallback(r), `${e.method} ${path} reached the table (got ${r.status} ${JSON.stringify(r.body)})`);
      }
    }
    for (const path of ["/api/nope", "/node/nope", "/git/nope", "/repl/nope", "/a2a/Bad", "/api/sessions/x/events"]) {
      const r = await s.api(path);
      assert.ok(isFallback(r), `${path} is a plain 404, got ${r.status} ${String(r.body).slice(0, 40)}`);
      assert.doesNotMatch(r.headers.get("content-type") ?? "", /html/);
    }
    const page = await s.api("/sessions/somewhere");
    assert.equal(page.status, 200, "a PWA path outside the reserved prefixes is still the app");
    assert.match(page.headers.get("content-type") ?? "", /html/);
  });

  test("scope: every route past read answers 403 view_only to a viewer, and to a phone a 2xx or a validation 4xx", async () => {
    const full = table.filter((e) => isDevice(e.auth) && e.auth.device !== "read");
    assert.ok(full.length >= 15, `the table has its FULL routes (${full.length})`);
    for (const e of full) {
      for (const path of samplePaths(e.path)) {
        const body = e.method === "GET" ? {} : { body: {} };
        const v = await s.api(path, { method: e.method, cookie: viewer, ...body });
        assert.equal(v.status, 403, `${e.method} ${path} to a viewer`);
        assert.equal(v.body.error, "view_only", `${e.method} ${path} to a viewer`);
      }
    }
    for (const e of full) {
      for (const path of samplePaths(e.path)) {
        const r = await s.api(path, { method: e.method, cookie: p.cookie, ...(e.method === "GET" ? {} : { body: {} }) });
        const what = `${e.method} ${path} to a phone: ${r.status} ${JSON.stringify(r.body)}`;
        if (r.status >= 200 && r.status < 300) continue;
        assert.ok(r.status >= 400 && r.status < 500 && ![401, 403, 405].includes(r.status), what);
        assert.equal(typeof r.body, "object", what);
        assert.ok(VALIDATION.has(r.body.error), what);
      }
    }
  });

  test("scope: every read route and the stream answer a viewer with 2xx", async () => {
    const view = table.filter((e) => isDevice(e.auth) && e.auth.device === "read" && e.method === "GET");
    assert.ok(view.length >= 12, `the table has its VIEW routes (${view.length})`);
    for (const e of view) {
      assert.equal(e.method, "GET", `${e.path} is a read`);
      for (const path of samplePaths(e.path, values)) {
        if (path.endsWith("/stream")) {
          assert.deepEqual(await stream(s, path, viewer), { opened: true }, `${path} opens for a viewer`);
          continue;
        }
        const r = await s.api(path, { cookie: viewer });
        assert.ok(r.status >= 200 && r.status < 300, `${path} to a viewer: ${r.status} ${JSON.stringify(r.body)}`);
      }
    }
    assert.equal((await s.api("/api/me", { cookie: viewer })).body.scope, "view");
    assert.equal((await s.api("/api/me", { cookie: p.cookie })).body.scope, "full");
  });

  test("scope: every self route refuses a viewer's and a phone's cookie", async () => {
    const s2 = await stack({ ALETHIO_CP_ID: "local", ALETHIO_CP_INDEX: "1", ALETHIO_REPL_SECRET: "repl-secret-for-scope-test-0123456789" });
    try {
      const cookies = [(await claimDevice(s2)).cookie, (await claimViewer(s2)).cookie];
      const self = table.filter((e) => e.auth === "self");
      assert.equal(self.length, 3);
      for (const e of self) {
        for (const path of samplePaths(e.path)) {
          for (const cookie of cookies) {
            for (const m of ["GET", "POST"]) {
              const r = await s2.api(path, { method: m, cookie, ...(m === "POST" ? { body: {} } : {}) });
              assert.ok(r.status === 401 || r.status === 405, `${m} ${path} with a ${cookie === cookies[0] ? "phone" : "viewer"} cookie: ${r.status}`);
            }
          }
        }
      }
    } finally {
      await s2.stop();
    }
  });

  test("scope: the cookie is Secure only over https", async () => {
    assert.match(index.cookieHeader("v", 60, new URL("https://cp.example/api/pair/claim")), /; Secure$/);
    for (const u of ["http://127.0.0.1:8790/", "http://localhost:8790/", "http://192.168.1.20:8790/"]) {
      const h = index.cookieHeader("v", 60, new URL(u));
      assert.doesNotMatch(h, /Secure/, u);
      assert.match(h, /HttpOnly; SameSite=Strict/, u);
    }
    const claimed = await s.api("/api/pair/claim", { body: { code: "0000-000000000000", kind: "viewer", name: "x" } });
    assert.equal(claimed.status, 401);
    const minted = await s.api("/api/pair/codes", { body: { kind: "viewer" }, cookie: p.cookie });
    assert.equal(minted.status, 200, "a phone mints viewer codes");
    const v = await claimViewer(s, minted.body.code, "Second desktop");
    assert.equal(v.res.status, 200);
    assert.doesNotMatch(v.res.headers.get("set-cookie") ?? "", /Secure/, "loopback http claim sets no Secure flag");
  });
});
