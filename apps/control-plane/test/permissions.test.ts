// The route table's permission column (docs/M5.1-PLAN.md §1.1, §1.2): every device route against
// every device kind, with a valid and a malformed body; the phone-only approvals setting; single-use
// bootstrap codes with their minute; the desktop bootstrap; the epoch; self-revocation; the CSP.
import type { NodeId, Permission, SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { mintCode } from "../dev/codes.ts";
import { FakeNode } from "../dev/fake-node.ts";
import { isDevice } from "../src/scope.ts";
import { ulid } from "../src/util.ts";
import { ids } from "@alethio/protocol";
import { claimAs, claimDevice, createSession, mintAndClaim, paired, sleep, stack, type Paired, type Res, type Stack } from "./lib.ts";
import { entries, loadIndex, samplePaths, type Entry } from "./routes.ts";

type Who = "device" | "desktop_phone_only" | "desktop" | "viewer";
const HOLDS: Record<Who, Permission[]> = {
  device: ["act", "approve", "grant", "read", "settings"],
  desktop_phone_only: ["act", "read"],
  desktop: ["act", "approve", "grant", "read"],
  viewer: ["read"],
};

const ULID = "[0-7][0-9A-HJKMNP-TV-Z]{25}";
const WI = `wi_${"0".repeat(26)}`;

interface Fixture {
  session: SessionId;
  eid: string;
  version: number;
  phase: boolean;
}

interface Row {
  needs: Permission;
  /** A request the handler accepts, or reaches its own checks with; GET routes send none. */
  valid?: (f: Fixture) => unknown;
  /** The handler parses a body: a malformed one is its 400 once the permission is held. */
  parses?: boolean;
  /** A concrete path when the sample path cannot carry the request (two groups of one pattern). */
  path?: string;
}

const crq = () => `crq-${ulid()}`;

/** The permission column as this test expects it; a device route missing here fails the walk. */
const EXPECTED: Record<string, Row> = {
  "GET /api/repos": { needs: "read" },
  "GET /api/repos/:name/refs": { needs: "read" },
  "PUT /api/repos/:name": { needs: "grant", valid: () => ({}), parses: true },
  "POST /api/sources/:name/secret": { needs: "grant", valid: () => ({}) },
  "GET /api/work-items": { needs: "read" },
  "POST /api/work-items/:wi/dismiss": { needs: "act", valid: () => ({}) },
  "POST /api/me/links": { needs: "grant", valid: () => ({ cp: "local" }), parses: true },
  "GET /api/replication": { needs: "act" },
  "GET /api/replication/objects": { needs: "act" },
  "POST /api/replication/sync": { needs: "act", valid: () => ({ cp: "cf" }) },
  "POST /api/replication/cancel": { needs: "act", valid: () => ({ client_request_id: crq() }) },
  "POST /api/replication/deployments": { needs: "grant", valid: () => ({ url: "https://cp.example" }) },
  "POST /api/replication/handoff": { needs: "grant", valid: () => ({ to: "cf", client_request_id: crq() }) },
  "POST /api/replication/force": { needs: "grant", valid: () => ({ client_request_id: crq(), acknowledge_lag: 0 }) },
  "POST /api/pair/codes": { needs: "grant", valid: () => ({ kind: "viewer" }), parses: true },
  "GET /api/me": { needs: "read" },
  "GET /api/me/settings": { needs: "read" },
  "PUT /api/me/settings": { needs: "settings", valid: (f) => ({ approvals_from_phone_only: f.phase }), parses: true },
  "POST /api/me/revoke": { needs: "read", valid: () => ({}) },
  "GET /api/nodes": { needs: "read" },
  "POST /api/nodes/:id/login": { needs: "act", valid: () => ({ provider: "openai", action: { kind: "check" } }), parses: true },
  "DELETE /api/nodes/:id": { needs: "act" },
  "GET /api/sessions": { needs: "read" },
  "POST /api/sessions": { needs: "act", parses: true },
  "GET /api/sessions/:id/events": { needs: "read" },
  "GET /api/sessions/:id/events/by-eid/:eid": { needs: "read" },
  "GET /api/sessions/:id/stream": { needs: "read" },
  "POST /api/sessions/:id/approvals": { needs: "approve", valid: () => ({ request_id: `apr_${ulid()}`, option_id: "allow" }), parses: true },
  "POST /api/sessions/:id/cancel": { needs: "act", valid: () => ({ client_request_id: crq() }), parses: true },
  "POST /api/sessions/:id/messages": { needs: "act", valid: () => ({ client_request_id: crq(), text: "next" }), parses: true },
  "GET /api/trees/:id": { needs: "read" },
  "GET /api/trees/:id/board": { needs: "read" },
  "POST /api/trees/:id/kill": { needs: "act", valid: () => ({ agent: "nobody", client_request_id: crq() }), parses: true },
  "POST /api/a2a/endpoints/:name/tokens": { needs: "grant", valid: () => ({}) },
  "DELETE /api/a2a/endpoints/:name/tokens": { needs: "grant" },
  "GET /api/registry": { needs: "read" },
  "GET /api/registry/versions/:version": { needs: "read" },
  "PUT /api/registry/items/:x/:x": {
    needs: "grant",
    path: "/api/registry/items/a2a_agent/helper",
    valid: () => ({ kind: "a2a_agent", name: "helper", card_url: "https://helper.example/card", auth: "none" }),
    parses: true,
  },
  "DELETE /api/registry/items/:x/:x": { needs: "grant", path: "/api/registry/items/a2a_agent/helper" },
};

/** Routes whose valid call ends the credential that made it: walked with a throwaway of the same kind. */
const ENDS_CALLER = new Set(["POST /api/me/revoke"]);

interface Answer {
  key: string;
  who: Who;
  body: "valid" | "malformed";
  status: number;
  error: unknown;
  needs: unknown;
}

const denied = (a: Answer) => a.status === 403;

function stream(s: Stack, path: string, cookie: string): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${s.url.replace(/^http/, "ws")}${path}`, { headers: { cookie, origin: s.origin } } as never);
    ws.addEventListener("open", () => {
      ws.close();
      resolve(true);
    });
    ws.addEventListener("close", () => resolve(false));
    ws.addEventListener("error", () => resolve(false));
  });
}

describe("permissions", () => {
  let table: Entry[];
  let s: Stack;
  let p: Paired;
  let fake: FakeNode;
  let f: Fixture;
  const cookies = {} as Record<Who, string>;
  const answers: Answer[] = [];
  /** Each path a device route is called at, keyed by its readable form (`EXPECTED`'s keys). */
  let calls: { e: Entry; key: string; path: string }[] = [];

  before(async () => {
    table = entries(await loadIndex());
    s = await stack();
    p = await paired(s);
    cookies.device = p.cookie;
    cookies.viewer = (await mintAndClaim(s, p.cookie, "viewer")).cookie;
    cookies.desktop = (await mintAndClaim(s, p.cookie, "desktop", "Desktop")).cookie;
    cookies.desktop_phone_only = cookies.desktop;
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello();
    const session = (await createSession(s, p, "crq-permissions")) as SessionId;
    fake.ack(await fake.job(session));
    await fake.emit(session, [{ type: "status", payload: { state: "starting" } }]);
    const ev = await s.api(`/api/sessions/${session.slice(8)}/events?after=0`, { cookie: p.cookie });
    const version = (await s.api("/api/registry", { cookie: p.cookie })).body.version as number;
    f = { session, eid: ev.body.events.at(-1).eid, version, phase: true };
    const values = { [ULID]: session.slice(8), "[a-z][a-z0-9-]{0,31}": "nm", ".+": encodeURIComponent(f.eid), "\\d{1,15}": String(version), "[^/]+": "x", [`wi_${ULID}`]: WI };
    const names: Record<string, string> = { [session.slice(8)]: ":id", nm: ":name", [encodeURIComponent(f.eid)]: ":eid", [String(version)]: ":version", x: ":x", [WI]: ":wi" };
    calls = table
      .filter((e) => isDevice(e.auth))
      .flatMap((e) => samplePaths(e.path, values).map((path) => ({ e, path, key: `${e.method} ${path.split("/").map((seg) => names[seg] ?? seg).join("/")}` })));
  });
  after(async () => {
    fake?.close();
    await s?.stop();
  });

  const setting = async (on: boolean) => {
    const r = await s.api("/api/me/settings", { method: "PUT", body: { approvals_from_phone_only: on }, cookie: p.cookie });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    f.phase = on;
  };


  const throwaway = async (who: Who) => (await mintAndClaim(s, p.cookie, who === "viewer" ? "viewer" : who === "device" ? "device" : "desktop")).cookie;

  async function walk(who: Who): Promise<void> {
    for (const { e, key, path: sampled } of calls) {
      const row = EXPECTED[key];
      assert.ok(row, `${key} is in the expected table`);
      const path = row.path ?? sampled;
      if (path.endsWith("/stream")) {
        assert.equal(await stream(s, path, cookies[who]), HOLDS[who].includes(row.needs), `${key} stream for ${who}`);
        continue;
      }
      const variants: [Answer["body"], unknown][] = e.method === "GET" ? [["valid", undefined]] : [
        ["valid", key === "POST /api/sessions" ? sessionBody() : (row.valid?.(f) ?? undefined)],
        ["malformed", "{not json"],
      ];
      for (const [kind, body] of variants) {
        const cookie = ENDS_CALLER.has(key) ? await throwaway(who) : cookies[who];
        const r: Res = await s.api(path, { method: e.method, cookie, ...(body === undefined ? (e.method === "GET" ? {} : { body: "" }) : { body }) });
        answers.push({ key, who, body: kind, status: r.status, error: r.body?.error, needs: r.body?.needs });
      }
    }
  }

  const sessionBody = () => ({
    client_request_id: crq(),
    prompt: "hi",
    node: p.node,
    harness: "claude-code",
    model: "deepseek-flash",
    repo: { provider: "node_local", node: p.node, name: "scratch" },
  });

  test("phone-only approvals are on when unset", async () => {
    assert.deepEqual(s.sql("UserDO", "SELECT * FROM settings"), [], "no settings row is stored");
    for (const who of ["device", "desktop", "viewer"] as const) {
      const r = await s.api("/api/me/settings", { cookie: cookies[who] });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { approvals_from_phone_only: true }, `${who} reads the effective value`);
    }
    const me = await s.api("/api/me", { cookie: cookies.desktop });
    assert.deepEqual({ kind: me.body.kind, scope: me.body.scope, permissions: me.body.permissions }, { kind: "desktop", scope: "full", permissions: HOLDS.desktop_phone_only });
    assert.deepEqual((await s.api("/api/me", { cookie: cookies.device })).body.permissions, HOLDS.device);
    const v = (await s.api("/api/me", { cookie: cookies.viewer })).body;
    assert.deepEqual({ kind: v.kind, scope: v.scope, permissions: v.permissions }, { kind: "viewer", scope: "view", permissions: HOLDS.viewer });
  });

  test("every device route answers each kind as its permission column says", async () => {
    const keys = new Set<string>();
    for (const { e, key } of calls) {
      keys.add(key);
      assert.equal(isDevice(e.auth) && e.auth.device, EXPECTED[key]?.needs, `${key} needs ${EXPECTED[key]?.needs}`);
    }
    assert.deepEqual(Object.keys(EXPECTED).filter((k) => !keys.has(k)), [], "every expected route is in the table");
    await setting(true);
    for (const who of ["device", "desktop_phone_only", "viewer"] as const) await walk(who);
    await setting(false);
    assert.deepEqual((await s.api("/api/me", { cookie: cookies.desktop })).body.permissions, HOLDS.desktop);
    await walk("desktop");
    await setting(true);
    assert.ok(answers.length > 4 * 40, `walked ${answers.length} requests`);
    for (const a of answers) {
      const row = EXPECTED[a.key]!;
      const what = `${a.key} (${a.body}) for ${a.who}: ${a.status} ${String(a.error)}`;
      if (!HOLDS[a.who].includes(row.needs)) {
        assert.equal(a.status, 403, what);
        if (a.who === "viewer") assert.equal(a.error, "view_only", what);
        else assert.deepEqual([a.error, a.needs], ["permission_denied", row.needs], what);
      } else {
        assert.ok(![401, 403, 405].includes(a.status) && a.status < 500, what);
      }
    }
  });

  test("the permission check precedes the body", () => {
    const writes = answers.filter((a) => a.body === "malformed");
    assert.ok(writes.length > 40, `${writes.length} malformed requests`);
    for (const m of writes) {
      const v = answers.find((a) => a.key === m.key && a.who === m.who && a.body === "valid")!;
      const row = EXPECTED[m.key]!;
      if (denied(v)) assert.deepEqual([m.status, m.error, m.needs], [v.status, v.error, v.needs], `${m.key} for ${m.who}: a malformed body gets the same 403`);
      else if (row.parses) assert.equal(m.status, 400, `${m.key} for ${m.who}: with the permission held a malformed body is a 400`);
    }
  });

  test("registry, repo, replication-move and pairing writes need grant", () => {
    const grant = [
      "PUT /api/registry/items/:x/:x",
      "DELETE /api/registry/items/:x/:x",
      "PUT /api/repos/:name",
      "POST /api/replication/deployments",
      "POST /api/replication/handoff",
      "POST /api/replication/force",
      "POST /api/pair/codes",
      "POST /api/me/links",
      "POST /api/sources/:name/secret",
      "POST /api/a2a/endpoints/:name/tokens",
      "DELETE /api/a2a/endpoints/:name/tokens",
    ];
    for (const key of grant) {
      const e = calls.find((c) => c.key === key)!.e;
      assert.deepEqual(e.auth, { device: "grant" }, key);
      const a = answers.find((x) => x.key === key && x.who === "desktop_phone_only" && x.body === "valid")!;
      assert.deepEqual([a.status, a.error, a.needs], [403, "permission_denied", "grant"], key);
      const held = answers.find((x) => x.key === key && x.who === "desktop" && x.body === "valid")!;
      assert.notEqual(held.status, 403, `${key} with the setting off`);
    }
    for (const key of ["POST /api/replication/sync", "POST /api/replication/cancel", "GET /api/replication"]) {
      assert.deepEqual(calls.find((c) => c.key === key)!.e.auth, { device: "act" }, `${key} moves nothing`);
    }
  });

  test("the desktop cannot approve or grant while approvals are phone-only", async () => {
    const options = [{ option_id: "allow", kind: "allow_once", name: "Allow" }];
    const awaiting = async () => {
      const session = (await createSession(s, p)) as SessionId;
      fake.ack(await fake.job(session));
      const request_id = `apr_${ulid()}`;
      await fake.batch(session, [
        fake.event(session, { type: "status", payload: { state: "starting" } }),
        fake.event(session, { type: "status", payload: { state: "running" } }),
        fake.event(session, { type: "approval_request", actor: { kind: "agent", harness: ids.harness("claude-code") }, payload: { request_id, tool_call_id: "tc_1", options, raw: {} } }),
      ]);
      return { uri: `/api/sessions/${session.slice(8)}/approvals`, request_id };
    };
    await setting(true);
    const a = await awaiting();
    const refused = await s.api(a.uri, { cookie: cookies.desktop, body: { request_id: a.request_id, option_id: "allow" } });
    assert.deepEqual([refused.status, refused.body], [403, { error: "permission_denied", needs: "approve" }]);
    const mint = await s.api("/api/pair/codes", { cookie: cookies.desktop, body: { kind: "device" } });
    assert.deepEqual([mint.status, mint.body], [403, { error: "permission_denied", needs: "grant" }], "a desktop cannot mint itself a phone");
    assert.equal((await s.api(a.uri, { cookie: p.cookie, body: { request_id: a.request_id, option_id: "allow" } })).status, 200, "the phone approves");
    await setting(false);
    const b = await awaiting();
    const decided = await s.api(b.uri, { cookie: cookies.desktop, body: { request_id: b.request_id, option_id: "allow" } });
    assert.equal(decided.status, 200, "with the setting off the desktop approves, from the next request on");
    await setting(true);
    const c = await awaiting();
    assert.equal((await s.api(c.uri, { cookie: cookies.desktop, body: { request_id: c.request_id, option_id: "allow" } })).status, 403, "turning it back on applies at once");
  });

  test("only a phone changes settings", async () => {
    await setting(true);
    for (const off of [true, false]) {
      await setting(off);
      const d = await s.api("/api/me/settings", { method: "PUT", cookie: cookies.desktop, body: { approvals_from_phone_only: !off } });
      assert.deepEqual([d.status, d.body], [403, { error: "permission_denied", needs: "settings" }], `the desktop with the setting ${off ? "on" : "off"}`);
      const v = await s.api("/api/me/settings", { method: "PUT", cookie: cookies.viewer, body: { approvals_from_phone_only: !off } });
      assert.deepEqual([v.status, v.body], [403, { error: "view_only" }]);
      assert.deepEqual((await s.api("/api/me/settings", { cookie: cookies.desktop })).body, { approvals_from_phone_only: off }, "nothing changed");
    }
    const phone = await s.api("/api/me/settings", { method: "PUT", cookie: p.cookie, body: { approvals_from_phone_only: true } });
    assert.deepEqual([phone.status, phone.body], [200, { approvals_from_phone_only: true }]);
    assert.equal((await s.api("/api/me/settings", { method: "PUT", cookie: p.cookie, body: { approvals_from_phone_only: "no" } })).status, 400);
  });

  test("revoke ends the caller's own credential", async () => {
    const desktop = await mintAndClaim(s, p.cookie, "desktop");
    const viewer = await mintAndClaim(s, p.cookie, "viewer");
    for (const c of [desktop, viewer]) {
      assert.equal((await s.api("/api/me", { cookie: c.cookie })).status, 200);
      const r = await s.api("/api/me/revoke", { cookie: c.cookie, body: {} });
      assert.equal(r.status, 204);
      assert.equal((await s.api("/api/me", { cookie: c.cookie })).status, 401, "the revoked credential is dead");
      assert.equal((await s.api("/api/me/revoke", { cookie: c.cookie, body: {} })).status, 401);
    }
    for (const who of ["device", "desktop", "viewer"] as const) assert.equal((await s.api("/api/me", { cookie: cookies[who] })).status, 200, `${who} is untouched`);
    const rows = s.sql<{ kind: string; revoked: number }>("UserDO", "SELECT kind, revoked_at IS NOT NULL AS revoked FROM devices WHERE kind = 'node'");
    assert.ok(rows.every((r) => !r.revoked), "the node is untouched");
  });

  test("assets carry the CSP", async () => {
    const csp = readFileSync(join(import.meta.dirname, "../../web/csp.txt"), "utf8").trim();
    const page = await s.api("/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /html/);
    assert.equal(page.headers.get("content-security-policy"), csp);
    const scripts = [...String(page.body).matchAll(/src="([^"]+\.js)"/g)].map((m) => m[1]!);
    assert.ok(scripts.length > 0, "the page loads a script");
    for (const path of [...scripts, "/sessions/somewhere"]) {
      const r = await s.api(path);
      assert.equal(r.status, 200, path);
      assert.equal(r.headers.get("content-security-policy"), csp, path);
    }
    assert.equal((await s.api("/api/me")).headers.get("content-security-policy"), null, "API replies are not pages");
  });
});

describe("bootstrap", () => {
  const open: Stack[] = [];
  after(async () => Promise.all(open.map((x) => x.stop())));
  /** A stack whose bootstrap codes are a node's, a phone's, a desktop's and a viewer's. */
  async function withDesktop(extra: Record<string, string> = {}) {
    const node = mintCode("node");
    const device = mintCode("device", [node.id]);
    const desktop = mintCode("desktop", [node.id, device.id]);
    const viewer = mintCode("viewer", [node.id, device.id, desktop.id]);
    const s = await stack({ ALETHIO_BOOTSTRAP_CODES: [node, device, desktop, viewer].map((c) => c.entry).join(","), ...extra });
    open.push(s);
    return { s, node, device, desktop, viewer };
  }

  test("a bootstrap code is single-use and expires 60 s after first sight", async () => {
    const { s, device, desktop, viewer } = await withDesktop();
    assert.equal((await s.api("/api/pair/state")).status, 200, "the shell's first poll sees the codes");
    await s.wd.kill();
    const rows = s.sql<{ kind: string; ttl: number; first: number }>("UserDO", "SELECT kind, expires_at - first_seen_at AS ttl, first_seen_at AS first FROM pairing_codes WHERE created_by = 'bootstrap' ORDER BY kind");
    assert.deepEqual(
      rows.map((r) => [r.kind, r.ttl]),
      [["desktop", 60_000], ["device", 3_600_000], ["node", 3_600_000], ["viewer", 60_000]],
    );
    await s.restart();
    assert.equal((await s.api("/api/pair/state")).status, 200);
    await s.wd.kill();
    const again = s.sql<{ first: number }>("UserDO", "SELECT first_seen_at AS first FROM pairing_codes WHERE created_by = 'bootstrap' ORDER BY kind");
    assert.deepEqual(again.map((r) => r.first), rows.map((r) => r.first), "a restart does not restart the minute");
    await s.restart();
    for (const [kind, code] of [["viewer", viewer.code], ["desktop", desktop.code], ["device", device.code]] as const) {
      assert.equal((await claimAs(s, kind, code)).res.status, 200, `the ${kind} code works once`);
      assert.equal((await claimAs(s, kind, code)).res.status, 401, `the ${kind} code works only once`);
    }
    const short = await withDesktop({ ALETHIO_BOOTSTRAP_TTL_MS: "400" });
    assert.equal((await short.s.api("/api/pair/state")).status, 200);
    await sleep(600);
    for (const [kind, code] of [["viewer", short.viewer.code], ["desktop", short.desktop.code]] as const) {
      assert.equal((await claimAs(short.s, kind, code)).res.status, 401, `an unclaimed ${kind} code dies once its time after first sight is up`);
    }
  });

  test("a desktop bootstrap dies at its first claim", async () => {
    const { s, device, desktop } = await withDesktop();
    const phone = await claimDevice(s, device.code);
    assert.equal(phone.res.status, 200);
    const first = await claimAs(s, "desktop", desktop.code);
    assert.equal(first.res.status, 200, "a desktop bootstrap claims");
    assert.equal((await s.api("/api/me", { cookie: first.cookie })).body.kind, "desktop");
    assert.equal((await s.api("/api/me/revoke", { cookie: first.cookie, body: {} })).status, 204);
    const next = mintCode("desktop");
    s.env.ALETHIO_BOOTSTRAP_CODES = next.entry;
    await s.restart();
    assert.equal((await claimAs(s, "desktop", next.code)).res.status, 401, "a later desktop bootstrap is dead, even with no live desktop");
    const viewer = mintCode("viewer");
    s.env.ALETHIO_BOOTSTRAP_CODES = viewer.entry;
    await s.restart();
    assert.equal((await claimAs(s, "viewer", viewer.code)).res.status, 200, "the viewer bootstrap stays mintable");
    const fromPhone = await mintAndClaim(s, phone.cookie, "desktop");
    assert.equal((await s.api("/api/me", { cookie: fromPhone.cookie })).body.kind, "desktop", "a phone's desktop code still pairs a desktop");
  });

  test("the epoch revokes desktops and revives their bootstrap", async () => {
    const { s, device, desktop } = await withDesktop();
    const phone = await claimDevice(s, device.code);
    const d = await claimAs(s, "desktop", desktop.code);
    assert.equal(d.res.status, 200);
    const dead = mintCode("desktop");
    s.env.ALETHIO_BOOTSTRAP_CODES = dead.entry;
    await s.restart();
    assert.equal((await claimAs(s, "desktop", dead.code)).res.status, 401, "dead before the reset");
    const revived = mintCode("desktop");
    s.env.ALETHIO_BOOTSTRAP_CODES = revived.entry;
    s.env.ALETHIO_PAIRING_EPOCH = "1";
    await s.restart();
    assert.equal((await s.api("/api/me", { cookie: d.cookie })).status, 401, "the desktop is revoked");
    assert.equal((await s.api("/api/me", { cookie: phone.cookie })).status, 401, "the phone is revoked");
    const again = await claimAs(s, "desktop", revived.code);
    assert.equal(again.res.status, 200, "a fresh desktop bootstrap works after the reset");
    assert.deepEqual((await s.api("/api/me", { cookie: again.cookie })).body.permissions, HOLDS.desktop, "a reset leaves no phone, so the fresh desktop can approve");
  });
});
