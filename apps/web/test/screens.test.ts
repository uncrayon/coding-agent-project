import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { add, emptyTotal, playwrightDriver, walk } from "../../../scripts/e2e/parity.mjs";
import { SCREENS } from "../src/screens.ts";
import { me, PERMISSIONS, pendingEvents, SESSION_ULID, summary, type KindName } from "./fixtures.ts";
import { node } from "./login-fixtures.ts";
import { bundle, launch, open, type Bundle } from "./pwa.ts";

let browser: Browser;
let b: Bundle;
before(async () => {
  [browser, b] = await Promise.all([launch(), bundle()]);
});
after(() => browser.close());

const tree = { agents: [], waits: [], floor: "escalation", spent: { nanousd: 0 }, limits: { budget: { nanousd: null } } };

test("every screen renders at both widths and offers exactly the actions each kind holds", async () => {
  const total = emptyTotal();
  for (const k of [...(Object.keys(PERMISSIONS) as KindName[]), "unpaired" as const]) {
    const api = { me: k === "unpaired" ? null : me(k), sessions: [summary()], nodes: [node()], events: pendingEvents(), reply: { [`GET /api/trees/${SESSION_ULID}`]: { status: 200, body: tree } } };
    const s = await open(browser, b, api, "/");
    const w = await walk(playwrightDriver(s.page), { label: k, permissions: k === "unpaired" ? [] : PERMISSIONS[k], data: ["pending approval", "paired machine"], params: { session: SESSION_ULID, tree: SESSION_ULID }, unpaired: k === "unpaired", graceMs: 50 });
    add(total, w);
    await s.close();
  }
  assert.deepEqual(total.problems, []);
  assert.equal(total.screens.size, SCREENS.length);
  assert.ok(total.checked > 40, `${total.checked} actions checked`);
});
