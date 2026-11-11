import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { pbkdf2Sync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, describe, test } from "node:test";
import { mintCode } from "../dev/codes.ts";
import { onFreePort } from "../dev/workerd.ts";
import { Gate, GateRefused, newSalt, parseCode, pbkdf2, sourceOf, verify, type CodeRow, type Hash } from "../src/pairing.ts";
import { claimDevice, claimNode, stack, until, sleep, writeSqlite, type Stack } from "./lib.ts";

const open: Stack[] = [];
async function fresh(env: Record<string, string> = {}): Promise<Stack> {
  const s = await stack(env);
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
    assert.deepEqual(me.body, { device: second.device, name: "second phone", scope: "full", kind: "device", permissions: ["act", "approve", "grant", "read", "settings"] });
    assert.equal((await claimDevice(s, nodeCode.body.code)).res.status, 401, "a node code does not enroll a device");
    await done(s);
  });

  test("claim sets HttpOnly SameSite=Strict cookie, Secure only over https", async () => {
    const s = await fresh();
    const { res, device } = await claimDevice(s);
    const set = res.headers.get("set-cookie") ?? "";
    assert.match(set, /^alethio_device=[A-Za-z0-9_-]{43};/);
    for (const attr of ["HttpOnly", "SameSite=Strict", "Path=/"]) assert.ok(set.includes(attr), `${attr} in ${set}`);
    assert.ok(!set.includes("Secure"), `WebKit drops a Secure cookie set over plain http (docs/M5-P0.md §4): ${set}`);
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

  test("a forged cf-connecting-ip on a local listener mints no new source: the flood shares one queue", async () => {
    const s = await fresh();
    const id = s.codes.device.slice(0, 4);
    const statuses = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        s.api("/api/pair/claim", { body: { code: `${id}-${String(i).padStart(12, "0")}`, kind: "device", name: "flood" }, headers: { "cf-connecting-ip": `203.0.113.${i}` } }).then((r) => r.status),
      ),
    );
    const refused = statuses.filter((x) => x === 429).length;
    assert.ok(refused >= 30, `${refused} of 40 refused 429: one listener queue holds 2, not one queue per forged address`);
    assert.equal(statuses.filter((x) => x !== 429 && x !== 401).length, 0, `${statuses}`);
    assert.equal((await claimDevice(s)).res.status, 200, "the code survives the flood");
    await done(s);
  });

  test("a stranger sweeping ids with wrong secrets cannot close the bootstrap code", async () => {
    const s = await fresh();
    const realId = s.codes.device.slice(0, 4);
    const claim = (code: string) => s.api("/api/pair/claim", { body: { code, kind: "device", name: "stranger" } });
    const wrong = (code: string) => code.slice(0, -1) + ((Number(code.at(-1)) + 1) % 10);
    for (let i = 0; i < 20; i++) assert.equal((await claim(`${String(i).padStart(4, "0")}-000000000000`)).status, 401);
    for (let i = 0; i < 20; i++) assert.equal((await claim(wrong(s.codes.device))).status, 401, `wrong secret ${i + 1} on id ${realId}`);
    const owner = await claimDevice(s);
    assert.equal(owner.res.status, 200, "twenty wrong secrets on the live id leave it claimable");
    const { cookie } = owner;
    const minted = (await s.api("/api/pair/codes", { body: { kind: "device" }, cookie })).body.code as string;
    await Promise.all(Array.from({ length: 10 }, () => claim(wrong(minted))));
    assert.equal((await claimDevice(s, minted, "second phone")).res.status, 200, "concurrent wrong secrets leave a minted code claimable");
    await done(s);
  });

  test("codes burned before schema 3 are claimable again", async () => {
    const s = await fresh();
    assert.equal((await s.api("/api/pair/claim", { body: { code: "0000-000000000000", kind: "device", name: "x" } })).status, 401);
    await s.wd.kill();
    writeSqlite(
      s.data,
      "UserDO",
      [
        ...["nodes", "source_secrets", "work_items", "login_nonces", "settings"].map((t) => `DROP TABLE ${t}`),
        "ALTER TABLE pairing_codes DROP COLUMN ticket_sha256",
        "ALTER TABLE pairing_codes ADD COLUMN failures INTEGER NOT NULL DEFAULT 5",
        "UPDATE pairing_codes SET closed_by = 'burned'",
        "ALTER TABLE sessions DROP COLUMN tree",
        "ALTER TABLE sessions DROP COLUMN conversation",
        "ALTER TABLE sessions DROP COLUMN source",
        "ALTER TABLE create_requests DROP COLUMN tree",
        "DROP TABLE a2a_tokens",
        "DROP TABLE a2a_tasks",
        "DROP TABLE a2a_sends",
        "UPDATE meta SET value = '2' WHERE key = 'schema_version'",
      ],
      "SELECT 1 FROM sqlite_master WHERE name = 'pairing_codes'",
    );
    await s.restart();
    assert.equal((await claimDevice(s)).res.status, 200, "the burned bootstrap code is live again");
    const cols = s.sql<{ name: string }>("UserDO", "SELECT name FROM pragma_table_info('pairing_codes')").map((c) => c.name);
    assert.ok(!cols.includes("failures"), `failures column dropped: ${cols}`);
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
    const { proc, codes, url } = await onFreePort((port) => {
      rmSync(data, { recursive: true, force: true });
      const proc = spawn(process.execPath, [join(import.meta.dirname, "../dev/dev-local.ts"), "--data", data, "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"] });
      const err: string[] = [];
      createInterface({ input: proc.stderr! }).on("line", (l) => err.push(l));
      const codes: Record<string, string> = {};
      let url = "";
      return new Promise<{ proc: typeof proc; codes: Record<string, string>; url: string }>((resolve, reject) => {
        proc.on("exit", (code) => reject(new Error(`dev-local exited ${code}: ${err.join("\n")}`)));
        createInterface({ input: proc.stdout! }).on("line", (l) => {
          const m = l.match(/^PAIRING_CODE (\S+) kind=(\w+)/);
          if (m) codes[m[2]!] = m[1]!;
          if (l.startsWith("LISTENING ")) url ||= l.slice("LISTENING ".length);
          if (codes.node && codes.device && url) resolve({ proc, codes, url });
        });
      });
    });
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
    pbkdf2(secret, salt).then((hash) => ({ id, kind: "device", salt, hash, created_by: "device:x", expires_at: Date.now() + 60_000, closed_by: null }));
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
    rows.set("5555", { ...(await live("5555", "222222222222")), closed_by: "device:y" });
    assert.equal((await verify((id) => rows.get(id), c.hash, "5555-222222222222", "device", Date.now(), alive)).kind, "no_code", "claimed");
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

  test("the hash gate runs one pbkdf2 at a time, gapMs apart", async () => {
    const starts: number[] = [];
    let running = 0;
    let most = 0;
    const slow: Hash = async () => {
      starts.push(Date.now());
      most = Math.max(most, ++running);
      await sleep(5);
      running--;
      return "h";
    };
    const gate = new Gate(slow, 40);
    const out = await Promise.all(Array.from({ length: 6 }, (_, i) => gate.run(`ip:${i}`, `${i}`, "s", "00")));
    assert.deepEqual(out, Array(6).fill("h"), "every admitted caller gets its hash");
    assert.equal(most, 1, "never two at once");
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i]! - starts[i - 1]! >= 39, `start ${i} is ${starts[i]! - starts[i - 1]!}ms after the previous`);
    let calls = 0;
    const flaky = new Gate(() => (calls++ === 0 ? Promise.reject(new Error("boom")) : Promise.resolve("ok")), 0);
    await assert.rejects(flaky.run("a", "1", "s", "00"));
    assert.equal(await flaky.run("a", "1", "s", "00"), "ok", "a failed hash does not wedge the gate");
  });

  test("a source is what the runtime vouches for; a client header alone never mints one", () => {
    const at = (headers: Record<string, string>, cf?: unknown) => sourceOf({ headers: new Headers(headers), cf });
    const forged = { "cf-connecting-ip": "203.0.113.9" };
    assert.equal(at({ ...forged, "x-alethio-listener": "lan" }, { clientIp: "192.168.1.20:51234" }), "listener:lan/ip:192.168.1.20", "workerd: listener and socket peer");
    assert.equal(at({ "x-alethio-listener": "loopback" }, { clientIp: "127.0.0.1:4000" }), "listener:loopback/ip:127.0.0.1");
    assert.equal(at({ "x-alethio-listener": "lan" }, { clientIp: "[fd00:1:2:3:aaaa::1]:4000" }), "listener:lan/ip6:fd00:1:2:3::/64", "one host's v6 addresses share a /64");
    assert.equal(at({ "x-alethio-listener": "lan" }, { clientIp: "[fd00:1:2:3:bbbb::9]:4000" }), "listener:lan/ip6:fd00:1:2:3::/64");
    assert.equal(at({ "x-alethio-listener": "lan" }, { clientIp: "[::ffff:10.0.0.7]:4000" }), "listener:lan/ip:10.0.0.7");
    assert.equal(at(forged, { colo: "AMS" }), "ip:203.0.113.9", "Cloudflare: the edge set it");
    assert.equal(at({ ...forged, "x-alethio-listener": "loopback" }, { colo: "AMS", clientIp: "198.51.100.1" }), "listener:loopback/ip:198.51.100.1", "the socket peer beats cf-connecting-ip");
    assert.equal(at(forged), "unknown", "no runtime word: one shared source");
    assert.equal(at({ ...forged, "x-alethio-listener": "lan" }), "listener:lan");
    assert.equal(at({ "cf-connecting-ip": "not an ip" }, { colo: "AMS" }), "unknown");
  });

  test("a full gate hands a newcomer the slot of a source holding two; it refuses only when every waiter is a different source", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const gate = new Gate(async () => (await held, "h"), 0, { perSource: 2, total: 4 });
    const settled = (p: Promise<string>) => p.then(() => "hashed", (e) => (e instanceof GateRefused ? "refused" : "error"));
    const inFlight = settled(gate.run("flood", "0", "s", "00"));
    await sleep(1);
    const flood = [gate.run("flood", "1", "s", "00"), gate.run("flood", "2", "s", "00")].map(settled);
    const others = [gate.run("a", "x", "s", "00"), gate.run("b", "x", "s", "00")].map(settled);
    assert.equal(gate.size(), 4);
    const owner = settled(gate.run("owner", "1234", "s", "00"));
    assert.equal(gate.size(), 4, "still bounded");
    assert.equal(await flood[1], "refused", "the flood's newest claim gave up its slot");
    assert.equal(await settled(gate.run("c", "x", "s", "00")), "refused", "every waiter is now a different source");
    release();
    assert.deepEqual(await Promise.all([inFlight, flood[0]!, ...others, owner]), ["hashed", "hashed", "hashed", "hashed", "hashed"]);
  });

  test("the gate is bounded: 2 per source, 32 in all, one per (code, source); a flood cannot grow it", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const gate = new Gate(async () => (await held, "h"), 0);
    const admitted: Promise<string>[] = [];
    const refused = (p: Promise<string>) => p.then(() => false, (e) => e instanceof GateRefused);
    admitted.push(gate.run("listener:lan", "1111", "s", "00"));
    await sleep(1);
    admitted.push(gate.run("listener:lan", "2222", "s", "00"));
    assert.equal(await refused(gate.run("listener:lan", "2222", "s", "00")), true, "the same code from the same source");
    admitted.push(gate.run("listener:lan", "3333", "s", "00"));
    const flood = await Promise.all(Array.from({ length: 300 }, (_, i) => refused(gate.run("listener:lan", `f${i}`, "s", "00"))));
    assert.equal(flood.every(Boolean), true, "a third queued claim from one source is refused without a hash");
    for (let i = 0; i < 40; i++) {
      const p = gate.run(`ip:${i}`, "x", "s", "00");
      p.catch(() => {});
      admitted.push(p.catch(() => "refused"));
    }
    assert.equal(gate.size(), 32, "never more than 32 wait");
    release();
    await Promise.all(admitted.map((p) => p.catch(() => "")));
  });

  test("a claim from another source waits at most the hash in flight and one round of a flooding source", async () => {
    const order: string[] = [];
    const tagged: Hash = async (secret) => {
      order.push(secret);
      return "h";
    };
    const gate = new Gate(tagged, 1);
    const lan = [gate.run("listener:lan", "1", "lan-1", "00"), gate.run("listener:lan", "2", "lan-2", "00")];
    const owner = gate.run("listener:loopback", "1234", "owner", "00");
    await Promise.all([...lan, owner]);
    assert.ok(order.indexOf("owner") <= 2, `the owner's claim was hash ${order.indexOf("owner") + 1}: ${order}`);
  });
});
