// The desktop's view-only device (docs/M5-PLAN.md §1.2, §1.3): viewer bootstrap codes stay
// claimable across launches, each once; the phone bootstrap still dies at the first phone; an M4
// database keeps its devices full; and codes.mjs mints codes the control plane accepts.
import type { NodeId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { mintCode } from "../dev/codes.ts";
import { FakeNode } from "../dev/fake-node.ts";
import { claimDevice, claimNode, claimViewer, stack, writeSqlite, type Stack } from "./lib.ts";

const open: Stack[] = [];
async function fresh(env: Record<string, string> = {}): Promise<Stack> {
  const s = await stack(env);
  open.push(s);
  return s;
}
after(async () => Promise.all(open.map((s) => s.stop())));

/** The bootstrap entries with every viewer entry replaced by `viewer`, as the shell's next launch sets them. */
const relaunch = (s: Stack, viewer: string) =>
  [...s.env.ALETHIO_BOOTSTRAP_CODES!.split(",").filter((e) => !e.endsWith(":viewer")), viewer].join(",");

describe("viewer", () => {
  test("viewer: a viewer bootstrap code works on a later launch after an earlier viewer claim, and each viewer code works once", async () => {
    const s = await fresh();
    const first = await claimViewer(s);
    assert.equal(first.res.status, 200);
    assert.match(first.device, /^device:[0-9A-Z]{26}$/);
    assert.equal((await s.api("/api/me", { cookie: first.cookie })).body.scope, "view");
    assert.equal((await claimViewer(s)).res.status, 401, "a viewer code works once");
    const next = mintCode("viewer");
    s.env.ALETHIO_BOOTSTRAP_CODES = relaunch(s, next.entry);
    await s.restart();
    const second = await claimViewer(s, next.code);
    assert.equal(second.res.status, 200, "the next launch's viewer code works while the first viewer is live");
    assert.equal((await claimViewer(s, next.code)).res.status, 401);
    assert.equal((await s.api("/api/me", { cookie: first.cookie })).status, 200, "a viewer claim revokes nothing");
    assert.equal((await claimViewer(s, s.codes.device)).res.status, 401, "a device code is not a viewer code");
    assert.equal((await claimDevice(s, next.code)).res.status, 401, "a viewer code is not a device code");
  });

  test("viewer: a device bootstrap code is refused after the first phone claim even with a fresh hash on a restart", async () => {
    const s = await fresh();
    assert.equal((await claimViewer(s)).res.status, 200);
    assert.equal((await claimDevice(s)).res.status, 200, "a viewer does not kill the phone's bootstrap");
    const again = mintCode("device");
    s.env.ALETHIO_BOOTSTRAP_CODES = `${again.entry},${mintCode("viewer").entry}`;
    await s.restart();
    assert.equal((await claimDevice(s, again.code)).res.status, 401);
    const state = await s.api("/api/pair/state");
    assert.equal(state.body.phone, "paired");
  });

  test("viewer: an M4 database upgraded keeps every device full", async () => {
    const s = await fresh();
    const phone = await claimDevice(s);
    const node = await claimNode(s);
    await s.wd.kill();
    writeSqlite(
      s.data,
      "UserDO",
      [
        `CREATE TABLE devices_m4(device_id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('node','device')), name TEXT,
           credential_kind TEXT CHECK (credential_kind IN ('token_sha256','ed25519')), credential TEXT UNIQUE,
           created_at TEXT, last_seen TEXT, revoked_at TEXT)`,
        "INSERT INTO devices_m4 SELECT * FROM devices WHERE kind != 'viewer'",
        "DROP TABLE devices",
        "ALTER TABLE devices_m4 RENAME TO devices",
        `CREATE TABLE pairing_codes_m4(id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('node','device')), salt TEXT, hash TEXT,
           created_by TEXT, expires_at INTEGER, closed_by TEXT, ticket_sha256 TEXT)`,
        "INSERT INTO pairing_codes_m4 SELECT id, kind, salt, hash, created_by, expires_at, closed_by, ticket_sha256 FROM pairing_codes WHERE kind != 'viewer'",
        "DROP TABLE pairing_codes",
        "ALTER TABLE pairing_codes_m4 RENAME TO pairing_codes",
        "DROP TABLE settings",
        "ALTER TABLE sessions DROP COLUMN conversation",
        "ALTER TABLE sessions DROP COLUMN source",
        "UPDATE meta SET value = '8' WHERE key = 'schema_version'",
      ],
      "SELECT 1 FROM sqlite_master WHERE name = 'devices'",
    );
    const m4 = s.sql<{ sql: string }>("UserDO", "SELECT sql FROM sqlite_master WHERE name = 'devices'")[0]!.sql;
    assert.doesNotMatch(m4, /viewer/, "the database is in its M4 form");
    await s.restart();
    const me = await s.api("/api/me", { cookie: phone.cookie });
    assert.equal(me.status, 200);
    assert.equal(me.body.scope, "full", "the M4 phone stays full");
    const fake = await FakeNode.connect(s.url, node.token, node.node as NodeId);
    assert.equal((await fake.hello()).t, "welcome", "the M4 node token still works");
    fake.close();
    const minted = await s.api("/api/pair/codes", { body: { kind: "viewer" }, cookie: phone.cookie });
    assert.equal((await claimViewer(s, minted.body.code)).res.status, 200, "the upgraded tables take a viewer");
    await s.wd.kill();
    assert.deepEqual(
      s.sql("UserDO", "SELECT kind FROM devices ORDER BY kind").map((r) => r.kind),
      ["device", "node", "viewer"],
    );
    assert.equal(s.sql("UserDO", "SELECT value FROM meta WHERE key = 'schema_version'")[0]!.value, "11", "the M5, M5.1 and M5.2 steps ran");
    await s.restart();
  });

  test("viewer: codes.mjs prints entries that the control plane accepts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codes-cli-"));
    try {
      const { build } = await import("esbuild");
      await build({ entryPoints: [join(import.meta.dirname, "../dev/codes.ts")], outfile: join(dir, "codes.mjs"), bundle: true, platform: "node", format: "esm", logLevel: "warning" });
      const out = JSON.parse(execFileSync(process.execPath, [join(dir, "codes.mjs"), "node", "device", "viewer"], { encoding: "utf8" })) as { codes: { kind: string; code: string; entry: string }[] };
      assert.deepEqual(out.codes.map((c) => c.kind), ["node", "device", "viewer"]);
      assert.equal(new Set(out.codes.map((c) => c.code.slice(0, 4))).size, 3, "ids are distinct");
      for (const c of out.codes) {
        assert.match(c.code, /^\d{4}-\d{12}$/);
        assert.ok(!c.entry.includes(c.code.slice(5)), "the entry carries no secret");
      }
      assert.throws(() => execFileSync(process.execPath, [join(dir, "codes.mjs"), "admin"], { stdio: "pipe" }), "an unknown kind is refused");
      const s = await fresh({ ALETHIO_BOOTSTRAP_CODES: out.codes.map((c) => c.entry).join(",") });
      const [node, device, viewer] = out.codes.map((c) => c.code) as [string, string, string];
      assert.equal((await claimNode(s, node)).res.status, 200);
      assert.equal((await claimDevice(s, device)).res.status, 200);
      const v = await claimViewer(s, viewer);
      assert.equal(v.res.status, 200);
      assert.equal((await s.api("/api/me", { cookie: v.cookie })).body.scope, "view");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
