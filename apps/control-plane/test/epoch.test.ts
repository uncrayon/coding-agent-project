// Pairing reset and pairing state (docs/M5-PLAN.md §1.3): a raised ALETHIO_PAIRING_EPOCH revokes
// every phone and viewer and revives the phone bootstrap, keeping the work; GET /api/pair/state
// tells the shell whether to show a phone code, on loopback only.
import type { NodeId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { mintCode } from "../dev/codes.ts";
import { FakeNode } from "../dev/fake-node.ts";
import { claimDevice, claimViewer, createSession, paired, sleep, stack, writeSqlite, type Stack } from "./lib.ts";

const open: Stack[] = [];
async function fresh(env: Record<string, string> = {}): Promise<Stack> {
  const s = await stack(env);
  open.push(s);
  return s;
}
after(async () => Promise.all(open.map((s) => s.stop())));

const HOUR = 3600_000;

describe("epoch", () => {
  test("epoch: a raised pairing epoch revokes every phone and viewer, keeps sessions and nodes, and makes a fresh device bootstrap work; an equal or lower epoch does nothing", async () => {
    const s = await fresh();
    const p = await paired(s);
    const viewer = (await claimViewer(s)).cookie;
    const session = await createSession(s, p, "crq-epoch");
    assert.equal((await claimDevice(s, mintCode("device").code)).res.status, 401, "the phone bootstrap is dead");

    const phoneCode = mintCode("device");
    s.env.ALETHIO_BOOTSTRAP_CODES = `${phoneCode.entry},${mintCode("viewer").entry}`;
    s.env.ALETHIO_PAIRING_EPOCH = "1";
    await s.restart();
    assert.equal((await s.api("/api/me", { cookie: p.cookie })).status, 401, "the phone is revoked");
    assert.equal((await s.api("/api/me", { cookie: viewer })).status, 401, "the viewer is revoked");
    assert.equal((await s.api("/api/pair/state")).body.phone, "unpaired");
    const phone = await claimDevice(s, phoneCode.code);
    assert.equal(phone.res.status, 200, "a fresh phone bootstrap works after the reset");
    const sessions = (await s.api("/api/sessions", { cookie: phone.cookie })).body as { session: string }[];
    assert.deepEqual(sessions.map((x) => x.session), [session], "sessions are kept");
    const fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    assert.equal((await fake.hello()).t, "welcome", "the node keeps its token");
    fake.close();

    for (const epoch of ["1", "0"]) {
      s.env.ALETHIO_PAIRING_EPOCH = epoch;
      s.env.ALETHIO_BOOTSTRAP_CODES = mintCode("device").entry;
      await s.restart();
      assert.equal((await s.api("/api/me", { cookie: phone.cookie })).status, 200, `epoch ${epoch} revokes nothing`);
      assert.equal((await s.api("/api/pair/state")).body.phone, "paired");
    }
    s.env.ALETHIO_PAIRING_EPOCH = "2";
    await s.restart();
    assert.equal((await s.api("/api/me", { cookie: phone.cookie })).status, 401, "a further raise revokes again");
  });
});

describe("pair-state", () => {
  test("pair-state: unpaired, then paired, then locked after the phone is revoked, and 404 on the lan listener", async () => {
    const s = await fresh();
    const before = await s.api("/api/pair/state");
    assert.equal(before.status, 200);
    assert.equal(before.body.phone, "unpaired");
    assert.equal(typeof before.body.code_expires_at, "string");
    const lan = await fetch(`http://127.0.0.1:${s.wd.lanPort}/api/pair/state`);
    assert.equal(lan.status, 404, "the LAN socket does not answer");
    const forged = await fetch(`http://127.0.0.1:${s.wd.lanPort}/api/pair/state`, { headers: { "x-alethio-listener": "loopback" } });
    assert.equal(forged.status, 404, "a LAN client cannot claim to be on loopback");
    await claimViewer(s);
    assert.equal((await s.api("/api/pair/state")).body.phone, "unpaired", "a viewer is not a phone");
    await claimDevice(s);
    assert.deepEqual((await s.api("/api/pair/state")).body, { phone: "paired", code_expires_at: null });
    await s.wd.kill();
    writeSqlite(s.data, "UserDO", ["UPDATE devices SET revoked_at = '2026-11-06T00:00:00.000Z' WHERE kind = 'device'"], "SELECT 1 FROM sqlite_master WHERE name = 'devices'");
    s.env.ALETHIO_BOOTSTRAP_CODES = mintCode("device").entry;
    await s.restart();
    assert.deepEqual((await s.api("/api/pair/state")).body, { phone: "locked", code_expires_at: null });
  });

  test("pair-state: code_expires_at is an hour after the first sight", async () => {
    const s = await fresh();
    const t0 = Date.now();
    const first = await s.api("/api/pair/state");
    const t1 = Date.now();
    const at = Date.parse(first.body.code_expires_at);
    assert.ok(at >= t0 + HOUR - 1000 && at <= t1 + HOUR, `expires ${first.body.code_expires_at}, first seen between ${new Date(t0).toISOString()} and ${new Date(t1).toISOString()}`);
    await sleep(50);
    await s.restart();
    assert.equal((await s.api("/api/pair/state")).body.code_expires_at, first.body.code_expires_at, "a restart does not restart the hour");
    const short = await fresh({ ALETHIO_BOOTSTRAP_TTL_MS: "300" });
    assert.equal((await short.api("/api/pair/state")).body.phone, "unpaired");
    await sleep(400);
    assert.deepEqual((await short.api("/api/pair/state")).body, { phone: "unpaired", code_expires_at: null }, "an expired code has no expiry to show");
  });
});
