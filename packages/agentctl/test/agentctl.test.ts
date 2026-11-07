import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { deployment, SECRET, type Deployment } from "../../../apps/control-plane/test/repl-stack.ts";
import { loadState, login, saveState } from "../src/client.ts";
import { digest, promote, replicate, status } from "../src/cmd-repl.ts";

const MAIN = join(import.meta.dirname, "../src/main.ts");

test("agentctl declares no dependencies", () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8"));
  assert.deepEqual(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies }), []);
  console.log("OK agentctl deps: 0");
});

test("agentctl prints usage for an unknown command", () => {
  const r = spawnSync(process.execPath, [MAIN, "nope"], { encoding: "utf8", env: { ...process.env, NODE_USE_ENV_PROXY: "1" } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /agentctl replicate --from <url> --to <url>/);
});

describe("agentctl against two local deployments", () => {
  let L: Deployment;
  let C: Deployment;
  const state = join(mkdtempSync(join(tmpdir(), "agentctl-")), "state.json");
  before(async () => {
    L = await deployment(8842, "local", 1);
    C = await deployment(8843, "cf", 2);
  });
  after(async () => {
    for (const d of [L, C]) await d?.stop();
    rmSync(dirname(state), { recursive: true, force: true });
  });

  test("login stores a device cookie in a 0600 state file", async () => {
    const id = await login(state, L.url, L.codes.device);
    assert.match(id, /^device:/);
    assert.equal(statSync(state).mode & 0o777, 0o600);
    // The device row replicates, so the same cookie works on cf (a login link would hand it over).
    const s = loadState(state);
    s.cookies[new URL(C.url).origin] = s.cookies[new URL(L.url).origin]!;
    saveState(state, s);
  });

  test("replicate waits for lag 0, and digest shows equal tables on both", async () => {
    const r = await replicate(state, L.url, C.url, true);
    assert.equal(r.deployment.cp, "cf");
    assert.equal(r.deployment.sync, true);
    const [a, b] = await Promise.all([digest(L.url, SECRET, null), digest(C.url, SECRET, null)]);
    assert.ok(a.length >= 2);
    for (const x of a) {
      const y = b.find((o) => o.name === x.name);
      assert.ok(y, x.name);
      assert.equal(y!.reply.tip.sha, x.reply.tip.sha, `${x.name} chain`);
      assert.deepEqual(y!.reply.tables, x.reply.tables, `${x.name} tables`);
    }
  });

  test("status names the primary and the sync replica; the CLI prints the same", async () => {
    const s = (await status(state, L.url, true)) as { primary: { cp: string }; deployments: { cp: { cp: string; sync: boolean } }[]; object_states: unknown[] };
    assert.equal(s.primary.cp, "local");
    assert.equal(s.deployments.find((d) => d.cp.sync)!.cp.cp, "cf");
    assert.ok(s.object_states.length >= 1);
    const cli = spawnSync(process.execPath, [MAIN, "status", "--cp", L.url, "--state", state], { encoding: "utf8", env: { ...process.env, NODE_USE_ENV_PROXY: "1" } });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).primary.cp, "local");
  });

  test("force is refused while the primary is reachable; promote hands off", async () => {
    await assert.rejects(promote(state, C.url, "cf", true, 0), /primary_reachable|not_sync|read_only/);
    const moved = await promote(state, L.url, "cf", false, null);
    assert.equal(moved.to, "cf");
    assert.deepEqual(moved.phases, ["fence", "drain", "assume"], "the source's recorded hand-off phases");
    const s = (await status(state, C.url, false)) as { self: { role: string }; primary: { cp: string } };
    assert.equal(s.primary.cp, "cf");
    assert.equal(s.self.role, "primary");
  });
});
