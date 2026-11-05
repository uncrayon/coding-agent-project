import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { pbkdf2Sync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, describe, test } from "node:test";
import { mintCode } from "../dev/codes.ts";
import { newSalt, parseCode, pbkdf2, verify, type CodeRow, type Hash } from "../src/pairing.ts";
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
    const another = mintCode("device");
    s.env.ALETHIO_BOOTSTRAP_CODES = another.entry;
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
    assert.equal((await s.api("/api/pair/claim", { body: { code: "0000-000000000000", kind: "node", name: "x" } })).status, 401);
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
    assert.match(nodeCode.body.code, /^\d{4}-\d{12}$/);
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

  test("25 bad lan claims on other ids do not block a valid lan claim", async () => {
    const s = await fresh();
    const realId = s.codes.device.slice(0, 4);
    for (let i = 0, sent = 0; sent < 25; i++) {
      const id = String(i).padStart(4, "0");
      if (id === realId) continue;
      const r = await s.api("/api/pair/claim", { body: { code: `${id}-000000000000`, kind: "device", name: "stranger" } });
      assert.equal(r.status, 401);
      sent++;
    }
    assert.equal((await claimDevice(s)).res.status, 200, "no shared bucket stands between the owner and a live code");
    await done(s);
  });

  test("fifth wrong secret burns that code only", async () => {
    const s = await fresh();
    const { cookie } = await claimDevice(s);
    const mint = async () => (await s.api("/api/pair/codes", { body: { kind: "device" }, cookie })).body.code as string;
    const [a, b, c] = [await mint(), await mint(), await mint()];
    const wrong = (code: string) => code.slice(0, -1) + ((Number(code.at(-1)) + 1) % 10);
    const claim = (code: string) => s.api("/api/pair/claim", { body: { code, kind: "device", name: "x" } });
    for (let i = 0; i < 4; i++) assert.equal((await claim(wrong(c))).status, 401);
    assert.equal((await claim(c)).status, 200, "four wrong secrets leave the code live");
    for (let i = 0; i < 5; i++) assert.equal((await claim(wrong(a))).status, 401);
    assert.equal((await claim(a)).status, 401, "the fifth wrong secret burned it");
    assert.equal((await claim(b)).status, 200, "another code is untouched");
    await done(s);
  });

  test("stored code is pbkdf2 with a per-code salt and the id in clear", async () => {
    const s = await fresh();
    const { cookie } = await claimDevice(s);
    const codes = [(await s.api("/api/pair/codes", { body: { kind: "node" }, cookie })).body.code, (await s.api("/api/pair/codes", { body: { kind: "node" }, cookie })).body.code];
    const rows = s.sql<{ id: string; salt: string; hash: string; created_by: string }>("UserDO", "SELECT * FROM pairing_codes WHERE created_by != 'bootstrap'");
    assert.equal(rows.length, 2);
    for (const code of codes) {
      const { id, secret } = parseCode(code)!;
      const row = rows.find((r) => r.id === id)!;
      assert.ok(row, `row for id ${id}`);
      assert.match(row.salt, /^[0-9a-f]{32}$/);
      assert.equal(row.hash, pbkdf2Sync(secret, Buffer.from(row.salt, "hex"), 100_000, 32, "sha256").toString("hex"));
      assert.ok(!JSON.stringify(rows).includes(secret), "the secret is stored nowhere");
    }
    assert.notEqual(rows[0]!.salt, rows[1]!.salt);
    assert.equal(s.sql("UserDO", "SELECT name FROM sqlite_master WHERE name = 'claim_attempts'").length, 0, "claim_attempts is gone");
    await done(s);
  });

  test("ninth live code of a kind is refused", async () => {
    const s = await fresh();
    const { cookie } = await claimDevice(s);
    for (let i = 0; i < 8; i++) assert.equal((await s.api("/api/pair/codes", { body: { kind: "device" }, cookie })).status, 200, `code ${i + 1}`);
    const ninth = await s.api("/api/pair/codes", { body: { kind: "device" }, cookie });
    assert.equal(ninth.status, 429);
    assert.deepEqual(ninth.body, { error: "rate_limited" });
    assert.equal((await s.api("/api/pair/codes", { body: { kind: "node" }, cookie })).status, 200, "the other kind has its own eight");
    await done(s);
  });

  test("bootstrap codes from dev-local verify once", async () => {
    const data = join(mkdtempSync(join(tmpdir(), "cp-devlocal-")), "data");
    const proc = spawn(process.execPath, [join(import.meta.dirname, "../dev/dev-local.ts"), "--data", data, "--port", String(PORT)], { stdio: ["ignore", "pipe", "inherit"] });
    const lines = createInterface({ input: proc.stdout! });
    const codes: Record<string, string> = {};
    let url = "";
    await new Promise<void>((resolve) =>
      lines.on("line", (l) => {
        const m = l.match(/^PAIRING_CODE (\S+) kind=(\w+)/);
        if (m) codes[m[2]!] = m[1]!;
        if (l.startsWith("LISTENING ")) url ||= l.slice("LISTENING ".length);
        if (codes.node && codes.device && url) resolve();
      }),
    );
    try {
      assert.match(codes.device!, /^\d{4}-\d{12}$/);
      const claim = (code: string, kind: string) =>
        fetch(`${url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify({ code, kind, name: "x" }) });
      assert.equal((await claim(codes.device!, "device")).status, 200);
      assert.equal((await claim(codes.node!, "node")).status, 200);
      assert.equal((await claim(codes.device!, "device")).status, 401);
      assert.equal((await claim(codes.node!, "node")).status, 401);
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.on("exit", r));
      rmSync(join(data, ".."), { recursive: true, force: true });
    }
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

describe("pairing claim cost", () => {
  const live = (id: string, secret: string, salt = newSalt()): Promise<CodeRow> =>
    pbkdf2(secret, salt).then((hash) => ({ id, kind: "device", salt, hash, created_by: "device:x", expires_at: Date.now() + 60_000, failures: 0, closed_by: null }));
  function counting(): { hash: Hash; calls: () => number } {
    let n = 0;
    return {
      hash: (secret, salt) => {
        n++;
        return pbkdf2(secret, salt);
      },
      calls: () => n,
    };
  }

  test("unknown id costs no pbkdf2", async () => {
    const rows = new Map([["1234", await live("1234", "111111111111")]]);
    const c = counting();
    const alive = () => true;
    for (const code of ["9999-111111111111", "1234-1", "", "abcd", "1234-111111111111".replace("1234", "0000")]) {
      assert.equal((await verify((id) => rows.get(id), c.hash, code, "device", Date.now(), alive)).kind, "no_code", code);
    }
    assert.equal((await verify((id) => rows.get(id), c.hash, "1234-111111111111", "node", Date.now(), alive)).kind, "no_code", "wrong kind");
    rows.set("5555", { ...(await live("5555", "222222222222")), closed_by: "burned" });
    assert.equal((await verify((id) => rows.get(id), c.hash, "5555-222222222222", "device", Date.now(), alive)).kind, "no_code", "burned");
    assert.equal(c.calls(), 0);
  });

  test("each claim costs at most one pbkdf2", async () => {
    const rows = new Map([["1234", await live("1234", "111111111111")]]);
    const alive = () => true;
    for (const [code, want] of [
      ["1234-111111111111", "match"],
      ["1234-111111111112", "wrong_secret"],
      ["1234 111111 111111", "match"],
    ] as const) {
      const c = counting();
      assert.equal((await verify((id) => rows.get(id), c.hash, code, "device", Date.now(), alive)).kind, want, code);
      assert.equal(c.calls(), 1, code);
    }
  });
});
