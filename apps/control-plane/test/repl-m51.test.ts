// M5.1's rows under replication (docs/M5.1-PLAN.md §1.2, §1.3): the settings row and a desktop's
// device row are captured, so a replica that answers reads (and a standby that becomes primary)
// gives every credential the permissions the primary gives it; pairing codes stay deployment-local;
// a tree's conversation column travels with its root row.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { DEFAULT_LIMITS } from "../src/limits.ts";
import { api, attach, call, converged, deployment, device, NODE, readDb, sqliteFiles, type Deployment } from "./repl-stack.ts";

const USER = "user:default";

async function put(d: Deployment, cookie: string, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(`${d.url}${path}`, { method: "PUT", headers: { cookie, origin: d.url, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}

describe("repl-m51 (two real workerd)", () => {
  let L: Deployment;
  let R: Deployment;
  before(async () => {
    L = await deployment("local", 1);
    R = await deployment("cf", 2);
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  test("settings and desktop rows replicate", async () => {
    const phone = await device(L);
    const minted = await api(L, phone, "/api/pair/codes", { kind: "desktop" });
    assert.equal(minted.status, 200);
    const claim = await fetch(`${L.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: L.url }, body: JSON.stringify({ code: minted.body.code, kind: "desktop", name: "Desktop" }) });
    assert.equal(claim.status, 200);
    const desktop = claim.headers.get("set-cookie")!.split(";")[0]!;
    assert.equal((await put(L, phone, "/api/me/settings", { approvals_from_phone_only: false })).status, 200);

    await attach([L, R], "UserDO", USER);
    await converged([L, R], "UserDO", USER);
    const me = (d: Deployment) => api(d, desktop, "/api/me");
    const onL = await me(L);
    const onR = await me(R);
    assert.equal(onR.status, 200, "the replica knows the desktop");
    assert.deepEqual(onR.body, onL.body);
    assert.deepEqual([onR.body.kind, onR.body.permissions], ["desktop", ["act", "approve", "grant", "read"]]);
    assert.deepEqual((await api(R, phone, "/api/me/settings")).body, { approvals_from_phone_only: false });
    assert.equal((await put(R, phone, "/api/me/settings", { approvals_from_phone_only: true })).status, 409, "only the primary writes settings");

    assert.equal((await put(L, phone, "/api/me/settings", { approvals_from_phone_only: true })).status, 200);
    await converged([L, R], "UserDO", USER);
    assert.deepEqual((await me(R)).body.permissions, ["act", "read"], "the replica follows the setting");

    const codes = (d: Deployment) =>
      sqliteFiles(d, "UserDO").flatMap((f) => {
        try {
          return readDb(f).prepare("SELECT id FROM pairing_codes WHERE created_by != 'bootstrap'").all();
        } catch {
          return [];
        }
      });
    assert.equal(codes(L).length, 1, "the minted desktop code is on the primary");
    assert.equal(codes(R).length, 0, "pairing codes stay deployment-local");
  });

  test("the conversation column replicates", async () => {
    const name = "swarm:00000000000000000000000051";
    const root = "session:00000000000000000000000051";
    const tree = { root, node: NODE, harness: "claude-code", model: "deepseek-flash", effort: null, limits: DEFAULT_LIMITS, floor: "escalation", origin: "human", conversation: true };
    assert.equal((await call(L, "SwarmDO", name, "init", [tree])).error, null);
    await attach([L, R], "SwarmDO", name);
    await converged([L, R], "SwarmDO", name);
    const row = (d: Deployment) => call(d, "SwarmDO", name, "__query", ["SELECT name, conversation FROM agents"]);
    assert.deepEqual((await row(R)).result, [{ name: "root", conversation: 1 }]);
    assert.deepEqual((await call(R, "SwarmDO", name, "conversationOf", [root])).result, { conversation: true, live_descendants: 0 }, "the replica's tree knows it is a conversation");
  });
});
