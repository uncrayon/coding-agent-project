import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { mintCode } from "../dev/codes.ts";
import { claimDevice, claimNode, stack, until, sleep, writeSqlite, type Stack } from "./lib.ts";

const PORT = 8791;
const open: Stack[] = [];
async function fresh(env: Record<string, string> = {}): Promise<Stack> {
  const s = await stack(PORT, env);
  open.push(s);
  return s;
}
async function done(s: Stack) {
  await s.stop();
  open.splice(open.indexOf(s), 1);
}
after(async () => Promise.all(open.map((s) => s.stop())));

describe("pairing", () => {
  test("bootstrap node code works once", async () => {
    const s = await fresh();
    const first = await claimNode(s);
    assert.equal(first.res.status, 200);
    assert.match(first.node, /^node:[0-9A-Z]{26}$/);
    assert.ok(first.token.length >= 32);
    assert.equal((await claimNode(s)).res.status, 401);
    await done(s);
  });

  test("bootstrap device code dead after first device", async () => {
    const s = await fresh();
    assert.equal((await claimDevice(s)).res.status, 200);
    assert.equal((await claimDevice(s)).res.status, 401);
    const another = mintCode();
    s.env.ALETHIO_BOOTSTRAP_CODES = `${another.hash}:device`;
    await s.restart();
    assert.equal((await claimDevice(s, another.code)).res.status, 401, "a new bootstrap device code is dead once a device exists");
    await done(s);
  });

  test("bootstrap codes dead after restart with same env", async () => {
    const s = await fresh();
    assert.equal((await claimNode(s)).res.status, 200);
    assert.equal((await claimDevice(s)).res.status, 200);
    await s.restart("SIGKILL");
    assert.equal((await claimNode(s)).res.status, 401);
    assert.equal((await claimDevice(s)).res.status, 401);
    await done(s);
  });

  test("bootstrap code expires an hour after first seen, across restarts", async () => {
    const s = await fresh({ ALETHIO_BOOTSTRAP_TTL_MS: "800" });
    assert.equal((await s.api("/api/pair/claim", { body: { code: "00000-00000", kind: "node", name: "x" } })).status, 401);
    await sleep(1000);
    await s.restart();
    assert.equal((await claimDevice(s)).res.status, 401, "restart does not restart the bootstrap clock");
    await done(s);
  });

  test("node token cannot mint codes", async () => {
    const s = await fresh();
    const { token } = await claimNode(s);
    assert.equal((await s.api("/api/pair/codes", { body: { kind: "device" }, cookie: `alethio_device=${token}` })).status, 401);
    assert.equal((await s.api("/api/pair/codes", { body: { kind: "device" }, headers: { authorization: `Bearer ${token}` } })).status, 401);
    assert.equal((await s.api("/api/me", { cookie: `alethio_device=${token}` })).status, 401);
    await done(s);
  });

  test("device mints node and device codes", async () => {
    const s = await fresh();
    const { cookie } = await claimDevice(s);
    const nodeCode = await s.api("/api/pair/codes", { body: { kind: "node" }, cookie });
    assert.equal(nodeCode.status, 200);
    assert.match(nodeCode.body.code, /^\d{5}-\d{5}$/);
    assert.ok(Date.parse(nodeCode.body.expires_at) > Date.now() + 9 * 60_000);
    assert.equal((await claimNode(s, nodeCode.body.code)).res.status, 200);
    const deviceCode = await s.api("/api/pair/codes", { body: { kind: "device" }, cookie });
    const second = await claimDevice(s, deviceCode.body.code, "second phone");
    assert.equal(second.res.status, 200);
    const me = await s.api("/api/me", { cookie: second.cookie });
    assert.deepEqual(me.body, { device: second.device, name: "second phone" });
    assert.equal((await claimDevice(s, nodeCode.body.code)).res.status, 401, "a node code does not enroll a device");
    await done(s);
  });

  test("claim sets HttpOnly SameSite=Strict cookie", async () => {
    const s = await fresh();
    const { res, device } = await claimDevice(s);
    const set = res.headers.get("set-cookie") ?? "";
    assert.match(set, /^alethio_device=[A-Za-z0-9_-]{43};/);
    for (const attr of ["HttpOnly", "SameSite=Strict", "Path=/", "Secure"]) assert.ok(set.includes(attr), `${attr} in ${set}`);
    assert.deepEqual(res.body, { device });
    await done(s);
  });

  test("code is single use", async () => {
    const s = await fresh();
    const { cookie } = await claimDevice(s);
    const { body } = await s.api("/api/pair/codes", { body: { kind: "device" }, cookie });
    assert.equal((await claimDevice(s, body.code)).res.status, 200);
    assert.equal((await claimDevice(s, body.code)).res.status, 401);
    await done(s);
  });

  test("code expires by alarm", async () => {
    const s = await fresh({ ALETHIO_CODE_TTL_MS: "1000" });
    const { cookie } = await claimDevice(s);
    const { body } = await s.api("/api/pair/codes", { body: { kind: "device" }, cookie });
    const minted = "SELECT count(*) AS n FROM pairing_codes WHERE created_by != 'bootstrap'";
    assert.equal(s.sql<{ n: number }>("UserDO", minted)[0]!.n, 1);
    await until("the alarm to delete the expired code", () => s.sql<{ n: number }>("UserDO", minted)[0]!.n === 0, 5000);
    assert.equal((await claimDevice(s, body.code)).res.status, 401);
    await done(s);
  });

  test("bad claims get 429 and live codes still work", async () => {
    const s = await fresh();
    const from = (ip: string) => ({ "cf-connecting-ip": ip });
    for (let i = 0; i < 5; i++) {
      const r = await s.api("/api/pair/claim", { body: { code: `0000${i}-00000`, kind: "device", name: "x" }, headers: from("10.0.0.1") });
      assert.equal(r.status, 401);
    }
    const limited = await s.api("/api/pair/claim", { body: { code: s.codes.device, kind: "device", name: "x" }, headers: from("10.0.0.1") });
    assert.equal(limited.status, 429);
    assert.deepEqual(limited.body, { error: "rate_limited" });
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    const other = await s.api("/api/pair/claim", { body: { code: s.codes.device, kind: "device", name: "x" }, headers: from("10.0.0.2") });
    assert.equal(other.status, 200, "the live code was not burned");
    for (let i = 0; i < 15; i++) {
      await s.api("/api/pair/claim", { body: { code: "11111-11111", kind: "node", name: "x" }, headers: from(`10.1.0.${i}`) });
    }
    const global = await s.api("/api/pair/claim", { body: { code: s.codes.node, kind: "node", name: "x" }, headers: from("10.2.0.1") });
    assert.equal(global.status, 429, "20 failures across addresses trip the global bucket");
    await done(s);
  });

  test("revoked device gets 401", async () => {
    const s = await fresh();
    const { cookie, device } = await claimDevice(s);
    assert.equal((await s.api("/api/me", { cookie })).status, 200);
    await s.wd.kill();
    writeSqlite(s.data, "UserDO", [`UPDATE devices SET revoked_at = '2026-11-05T00:00:00Z' WHERE device_id = '${device}'`], "SELECT 1 FROM sqlite_master WHERE name = 'devices'");
    await s.restart();
    assert.equal((await s.api("/api/me", { cookie })).status, 401);
    await done(s);
  });

  test("post with foreign Origin gets 403", async () => {
    const s = await fresh();
    const { cookie } = await claimDevice(s);
    assert.equal((await s.api("/api/pair/codes", { body: { kind: "device" }, cookie, origin: "http://evil.example" })).status, 403);
    assert.equal((await s.api("/api/pair/codes", { body: { kind: "device" }, cookie, origin: null })).status, 403, "a cookie POST without Origin");
    assert.equal((await s.api("/api/pair/claim", { body: { code: "1", kind: "device", name: "x" }, origin: "http://evil.example" })).status, 403);
    assert.equal((await s.api("/api/pair/codes", { body: { kind: "device" }, cookie })).status, 200);
    await done(s);
  });
});
