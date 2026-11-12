import assert from "node:assert/strict";
import { test } from "node:test";
import { mintCode } from "../dev/codes.ts";
import { claimAs, stack } from "./lib.ts";

test("a first desktop can approve until a phone is paired, and explicit phone-only policy survives phone revocation", async () => {
  const desktop = mintCode("desktop");
  const phone = mintCode("device", [desktop.id]);
  const s = await stack({ ALETHIO_BOOTSTRAP_CODES: [desktop.entry, phone.entry].join(",") });
  try {
    await s.api("/api/pair/state");
    const d = await claimAs(s, "desktop", desktop.code);
    assert.equal(d.res.status, 200);
    const before = await s.api("/api/me", { cookie: d.cookie });
    assert.deepEqual(before.body.permissions, ["act", "approve", "grant", "read"]);
    assert.deepEqual((await s.api("/api/me/settings", { cookie: d.cookie })).body, { approvals_from_phone_only: false });
    const p = await claimAs(s, "device", phone.code);
    assert.equal(p.res.status, 200);
    assert.deepEqual((await s.api("/api/me", { cookie: d.cookie })).body.permissions, ["act", "read"]);
    assert.equal((await s.api("/api/me/settings", { method: "PUT", cookie: p.cookie, body: { approvals_from_phone_only: true } })).status, 200);
    assert.equal((await s.api("/api/me/revoke", { method: "POST", cookie: p.cookie, body: {} })).status, 204);
    assert.deepEqual((await s.api("/api/me", { cookie: d.cookie })).body.permissions, ["act", "read"]);
  } finally { await s.stop(); }
});
