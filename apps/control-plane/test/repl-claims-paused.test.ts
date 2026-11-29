import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { WATCH_MS } from "../src/repl/transport.ts";
import { api, call, deployment, device, lagZero, until, type Deployment } from "./repl-stack.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** UserDO's platform alarm on `d`, or null when none is set. */
const alarm = async (d: Deployment) => (await call(d, "UserDO", "user:default", "__alarm")).result as number | null;

/** Two deployments, `local` primary and `cf` its sync replica, with nothing left to ship. */
async function pair(): Promise<{ L: Deployment; R: Deployment; cookie: string }> {
  const L = await deployment("local", 1);
  const R = await deployment("cf", 2);
  const cookie = await device(L);
  const r = await api(L, cookie, "/api/replication/deployments", { url: R.url, sync: null, client_request_id: "c1" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await lagZero(L, cookie);
  return { L, R, cookie };
}

// Nothing is written once the replica holds the primary's tip: the status alone must notice the
// sync replica go and come back (docs/M4-PLAN.md §1.2, "claims paused: sync replica <cp> unreachable").
describe("repl-claims-paused (real workerd)", () => {
  let L: Deployment;
  let R: Deployment;
  let cookie = "";
  before(async () => {
    ({ L, R, cookie } = await pair());
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  const paused = async () => (await api(L, cookie, "/api/replication")).body.claims_paused as string | null;

  test("repl-claims-paused: an idle primary nobody watches sets no alarm, and a status read arms one", async () => {
    await sleep(WATCH_MS + 2000);
    for (let i = 0; i < 20; i++) {
      assert.equal(await alarm(L), null, `sample ${i}: an unwatched idle primary must be able to sleep`);
      await sleep(100);
    }
    await paused();
    await until("a probe alarm", async () => (await alarm(L)) !== null, 2000);
  });

  test("repl-claims-paused: an idle primary pauses claims when its sync replica dies, and resumes when it returns", async () => {
    await sleep(1500);
    assert.equal(await paused(), null);
    await R.wd.kill("SIGKILL");
    await until("claims paused", async () => (await paused()) === "cf", 5000);
    const row = (await api(L, cookie, "/api/replication")).body.deployments.find((d: { cp: { cp: string } }) => d.cp.cp === "cf");
    assert.match(String(row.last_error), /^probe: 0 /);
    await R.restart();
    await until("claims resumed", async () => (await paused()) === null, 5000);
  });
});

// A sync replica the primary cannot reach pulls; only how long ago it last pulled tells it is gone.
describe("repl-claims-paused: a sync replica that only pulls (real workerd)", () => {
  let L: Deployment;
  let R: Deployment;
  let cookie = "";
  before(async () => {
    ({ L, R, cookie } = await pair());
    const cut = await call(L, "UserDO", "user:default", "__sql", [["DELETE FROM cp_links WHERE src = 'local' AND dst = 'cf'"], null, false]);
    assert.equal(cut.error, null);
    await until("local to drop its link to cf", async () => !(await api(L, cookie, "/api/replication")).body.links.some((l: { from: string; to: string }) => l.from === "local" && l.to === "cf"));
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  const paused = async () => (await api(L, cookie, "/api/replication")).body.claims_paused as string | null;

  test("repl-claims-paused: claims pause when a pulling sync replica stops pulling, and resume when it pulls again", async () => {
    await sleep(1500);
    for (let i = 0; i < 10; i++) {
      assert.equal(await paused(), null, `sample ${i}: the replica pulls every tick`);
      await sleep(100);
    }
    await R.wd.kill("SIGKILL");
    await until("claims paused", async () => (await paused()) === "cf", 5000);
    await R.restart();
    await until("claims resumed", async () => (await paused()) === null, 10_000);
  });
});
