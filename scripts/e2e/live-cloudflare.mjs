#!/usr/bin/env node
// OPT-IN LIVE TEST of Cloudflare compute (docs/CLOUDFLARE-COMPUTE.md §8). It deploys to a real
// Cloudflare account, runs a container for a few minutes and calls DeepSeek with a real key, then
// removes everything it deployed. It never runs unless ALETHIO_LIVE_CLOUDFLARE=1.
//
//   (set -a; . <repo>/.env; set +a; ALETHIO_LIVE_CLOUDFLARE=1 DOCKER_HOST=… node scripts/e2e/live-cloudflare.mjs)
//
// Needs: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (an account token with the three permission
// groups, on Workers Paid), DEEPSEEK_API_KEY, a Docker engine that builds linux/amd64 (DOCKER_HOST),
// wrangler on PATH, `target/debug/alethio-node` built with `--features test-fake-upstream`,
// `apps/compute/dist/worker.js`, and `apps/compute/container/bundle` (prepare.mjs).
//
// The user's node, control plane and the tree's root run here on fakes (as in cloudflare-relay.mjs);
// the Cloudflare machine is real: the Worker `alethio-compute-test`, its container, and its child
// agent's model calls to api.deepseek.com, which the Worker signs with the key the setup sent.
// Checks: l.connect, l.setup, l.online, l.spawn (the child runs on the machine, priced, status 200
// from DeepSeek through the key injection), l.teardown (no Worker, container app or image left).
// The keys are read from the environment once, removed from it, and reach children only on stdin.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, sleep } from "./lib.mjs";
import { defaultReply } from "./fake-openai.mjs";
import { eventsOf, modelCalls, summaryOf } from "./m52-observe.mjs";
import { api, claimDevice, nodeCapabilities, portsFree, restartNode, startStack } from "./m52-stack.mjs";

const WORKER_NAME = "alethio-compute-test";
const NODE_BIN = join(root, "target/debug/alethio-node");
const ENDED = ["idle", "done", "failed", "cancelled"];

if (process.env.ALETHIO_LIVE_CLOUDFLARE !== "1") {
  console.log("SKIP live-cloudflare: set ALETHIO_LIVE_CLOUDFLARE=1 to deploy to a real Cloudflare account");
  process.exit(0);
}
const secret = (k) => {
  const v = process.env[k];
  delete process.env[k];
  return v;
};
const CF_TOKEN = secret("CLOUDFLARE_API_TOKEN");
const CF_ACCOUNT = secret("CLOUDFLARE_ACCOUNT_ID");
const DEEPSEEK = secret("DEEPSEEK_API_KEY");
for (const k of ["OPENROUTER_API_KEY", "CLOUDFLARE_ACCESS_KEY_ID", "CLOUDFLARE_SECRET_ACCESS_KEY"]) delete process.env[k];

const results = [];
const expect = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
};

async function until(what, ms, f, every = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

const cfApi = (path) => fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}${path}`, { headers: { authorization: `Bearer ${CF_TOKEN}` } }).then((r) => r.json());

function cli(data, args, { input, env = {} } = {}) {
  const r = spawnSync(NODE_BIN, ["cloudflare", ...args, "--data", data], { input, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}), ...env }, maxBuffer: 1 << 26 });
  const last = r.stdout.trim().split("\n").at(-1);
  if (r.status !== 0) throw new Error(`cloudflare ${args[0]} exited ${r.status}: ${r.stderr.trim().slice(-600)}`);
  return JSON.parse(last);
}

async function main() {
  for (const [what, ok] of [["CLOUDFLARE_API_TOKEN", CF_TOKEN], ["CLOUDFLARE_ACCOUNT_ID", CF_ACCOUNT], ["DEEPSEEK_API_KEY", DEEPSEEK], [NODE_BIN, existsSync(NODE_BIN)], ["apps/compute/dist/worker.js", existsSync(join(root, "apps/compute/dist/worker.js"))], ["apps/compute/container/bundle", existsSync(join(root, "apps/compute/container/bundle/bin/alethio-node"))]])
    if (!ok) throw new Error(`missing ${what}`);
  const before = await cfApi("/workers/scripts");
  if (before.result?.some((s) => s.id === WORKER_NAME)) throw new Error(`${WORKER_NAME} already exists; remove it first`);

  const run = mkdtempSync(join(tmpdir(), "alethio-cf-live-"));
  let port = 0;
  for (let i = 0; i < 20 && !port; i++) {
    const base = 19400 + Math.floor(Math.random() * 400) * 10;
    if ((await portsFree(base, 10)) === null) port = base;
  }
  const stack = await startStack({ run, port, nodeBin: NODE_BIN });
  const env = { ALETHIO_TEST_CF_KEY_FILE: join(run, "cf-test-key") };
  let deployed = false;
  try {
    const cookie = await claimDevice(stack);
    const ctx = { stack, cookie };
    const macNode = execFileSync(NODE_BIN, ["identity", "--data", stack.dirs.data], { encoding: "utf8" }).split(" ")[1];

    // l.connect: the real check against Cloudflare's API.
    const connected = cli(stack.dirs.data, ["connect", "--account", CF_ACCOUNT, "--token-stdin"], { input: CF_TOKEN, env });
    expect("l.connect", connected.ok === true, connected.refused ? JSON.stringify(connected.refused) : connected.account?.name);
    if (!connected.ok) return;

    // The real DeepSeek key on this node, so setup can send it to the Worker.
    spawnSync(NODE_BIN, ["secrets", "set", "provider/deepseek", "--stdin", "--data", stack.dirs.data], { input: DEEPSEEK, env: { PATH: process.env.PATH } });

    // l.setup: one machine, the DeepSeek key sent.
    const code = (await api(stack, cookie, "/api/pair/codes", { kind: "node" })).body.code;
    const t0 = Date.now();
    deployed = true;
    const done = cli(stack.dirs.data, ["setup", "--worker-js", join(root, "apps/compute/dist/worker.js"), "--image-dir", join(root, "apps/compute/container"), "--worker", WORKER_NAME, "--logs", "--input-stdin"], { input: JSON.stringify({ codes: [code], providers: ["deepseek"] }), env });
    expect("l.setup", done.url?.startsWith("https://") && done.machines?.length === 1, `${done.worker} in ${Math.round((Date.now() - t0) / 1000)} s`);
    const cloud = done.machines[0];

    // l.online: the bridge starts the container and its node says hello through the relay.
    cli(stack.dirs.data, ["machine", "on", "1"], { env });
    await restartNode(stack, { env });
    const t1 = Date.now();
    // Fails fast when the bridge turned the machine off (start_failed), with the relay's answer from the node log.
    const caps = await until("the Cloudflare machine's hello", 600_000, () => {
      const st = cli(stack.dirs.data, ["status"], { env });
      if (st.machines?.[0]?.off_reason) throw new Error(`machine off: ${st.machines[0].off_reason}; ${stack.node.lines.filter((l) => /cloudflare bridge/.test(l.line)).map((l) => l.line).slice(-3).join(" | ")}`);
      return nodeCapabilities(stack.dirs.cp, cloud.node);
    }, 5000).catch((e) => (console.log(`l.online: ${e.message}`), null));
    expect("l.online", (caps?.features ?? []).includes("cloudflare_compute"), caps ? `hello after ${Math.round((Date.now() - t1) / 1000)} s; harnesses ${caps.harnesses.map((h) => `${h.id}:${h.state}`).join(",")}` : "no hello");
    if (!caps) return;
    await until("pi ready on the machine", 300_000, () => nodeCapabilities(stack.dirs.cp, cloud.node)?.harnesses.some((h) => h.id === "pi" && h.state === "ready"), 5000).catch(() => null);

    // A remote repo, and a tree here whose root spawns a child onto the machine.
    const seed = join(run, "seed");
    mkdirSync(seed);
    writeFileSync(join(seed, "README.md"), "# demo\n");
    const genv = { PATH: process.env.PATH, HOME: stack.dirs.home, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.invalid", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.invalid" };
    for (const a of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "seed"]]) execFileSync("git", ["-C", seed, ...a], { env: genv });
    await fetch(`${stack.cp.url}/api/repos/demo`, { method: "PUT", headers: { cookie, "content-type": "application/json", origin: stack.cp.url }, body: JSON.stringify({ trunk: "main" }) });
    execFileSync(NODE_BIN, ["repo", "push", "demo", "--dir", seed, "--trunk", "main", "--data", stack.dirs.data], { env: { PATH: process.env.PATH } });
    const repo = { provider: "remote", repo: "demo", base: "refs/heads/main" };
    let spawned = false;
    const spawnReply = (body) => {
      const tools = (body?.tools ?? []).flatMap((t) => (t?.type === "namespace" ? t.tools ?? [] : [t]));
      const tool = tools.find((t) => /agents__spawn$/.test(t?.name ?? ""));
      if (spawned || !tool) return defaultReply(body);
      spawned = true;
      return { kind: "tool", call: { name: tool.name, args: { name: "kid", harness: "pi", model: "deepseek-flash", node: "Cloudflare 1", workspace: "fork", brief: { goal: "Reply with exactly the word KDONE.", acceptance: [{ id: "k1", text: "says KDONE" }], report: "one line", roster: [] } } } };
    };
    stack.openai.script(...Array.from({ length: 40 }, () => spawnReply));
    const tree = await api(stack, cookie, "/api/sessions", { client_request_id: `e2e-${randomBytes(6).toString("hex")}`, prompt: "Spawn one helper.", node: macNode, harness: "pi", model: "deepseek-flash", effort: null, repo, approval_floor: "none", nodes: [macNode, cloud.node], on_offline: null, move_after_ms: null });
    if (tree.status !== 200) throw new Error(`tree create ${tree.status} ${JSON.stringify(tree.body)}`);
    const kid = await until("the child on the machine", 300_000, async () => ((await api(stack, cookie, "/api/sessions")).body ?? []).find((x) => x.tree?.root === tree.body.session && x.tree?.name === "kid"), 3000).catch(() => null);
    const ended = kid ? await until("the child to end", 600_000, async () => { const x = await summaryOf(ctx, kid.session); return x && ENDED.includes(x.state) ? x : null; }, 3000).catch(() => null) : null;
    const kevents = kid ? await eventsOf(ctx, kid.session) : [];
    const placed = kevents.find((e) => e.type === "placement")?.payload;
    const calls = modelCalls(kevents);
    expect("l.spawn", placed?.node === cloud.node && ["idle", "done"].includes(ended?.state), `child on ${placed?.node ?? "?"}, ended ${ended?.state}`);
    expect("l.deepseek_through_injection", calls.length > 0 && calls.every((c) => c.status === 200 && c.cost), JSON.stringify(calls.map((c) => ({ status: c.status, provider: c.provider, cost: c.cost?.nanousd, error: c.error }))).slice(0, 400));
    const answer = kevents.filter((e) => e.type === "message" || e.type === "agent_message").map((e) => JSON.stringify(e.payload)).join(" ");
    expect("l.answer", /KDONE/.test(answer) || /KDONE/.test(JSON.stringify(kevents)), "the child's reply");

    cli(stack.dirs.data, ["machine", "off", "1"], { env });
    await until("the machine to stop", 60_000, () => !cli(stack.dirs.data, ["status"], { env }).live?.running?.includes(1), 3000).catch(() => null);
  } finally {
    // l.teardown: always, and checked against the API.
    if (deployed) {
      let removed = null;
      try {
        removed = cli(stack.dirs.data, ["teardown"], { env });
      } catch (e) {
        console.log(`teardown: ${e.message}`);
      }
      if ((await cfApi("/workers/scripts")).result?.some((s) => s.id === WORKER_NAME)) {
        // Last resort, so a failed run never leaves the Worker: wrangler with the token, in a scratch HOME.
        const home = join(run, "rm-home");
        mkdirSync(join(home, ".docker"), { recursive: true });
        writeFileSync(join(home, ".docker/config.json"), "{}");
        const r = spawnSync("wrangler", ["delete", WORKER_NAME, "--force"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, DOCKER_CONFIG: join(home, ".docker"), CLOUDFLARE_API_TOKEN: CF_TOKEN, CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT, CI: "1", WRANGLER_SEND_METRICS: "false" } });
        console.log(`fallback delete of ${WORKER_NAME}: exit ${r.status}`);
      }
      const scripts = await cfApi("/workers/scripts");
      const apps = await cfApi("/containers/applications");
      const left = [...(scripts.result ?? []).filter((s) => s.id === WORKER_NAME).map((s) => s.id), ...(apps.result ?? []).filter((a) => a.name?.startsWith(WORKER_NAME)).map((a) => a.name)];
      expect("l.teardown", left.length === 0, removed ? removed.removed.join(", ") : `left: ${left.join(", ")}`);
    }
    await stack.stop();
    rmSync(run, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `FAIL ${failed.length} of ${results.length}` : `PASS all ${results.length}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => {
  console.error(`ERROR ${e.message}`);
  process.exitCode = 1;
});
