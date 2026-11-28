#!/usr/bin/env node
// Hermetic end-to-end check of Cloudflare compute's relay path (docs/CLOUDFLARE-COMPUTE.md §8), with
// no Cloudflare account: the relay Worker (apps/compute/dist/worker.js) runs on local workerd, the
// user's node runs the bridge, and a second node plays the Cloudflare machine, dialing the relay's
// container-side entrypoint as its control plane. Fake model upstreams answer every call.
//
//   cargo build -p alethio-node --features test-fake-upstream && node apps/compute/build.mjs
//   node scripts/e2e/cloudflare-relay.mjs [--keep] [--log]
//
// Checks: r.online (the machine's hello reaches NodeDO through the relay, with cloudflare_compute),
// r.session (a session placed on it clones a remote repo over the relay's git path, runs on the fake
// model and finishes with recorded events and a priced model call), r.spawn (a tree on this computer
// spawns a child onto the machine, and its placement event names it), r.refused (the relay refuses a
// control plane route that is not a node route), r.idle_off (turning the machine off stops the bridge).
// Exit 0 when every check passes, 1 otherwise.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { root, sleep } from "./lib.mjs";
import { defaultReply } from "./fake-openai.mjs";
import { eventsOf, modelCalls, summaryOf } from "./m52-observe.mjs";
import { api, claimDevice, nodeCapabilities, nodeEnvFor, portsFree, restartNode, startStack } from "./m52-stack.mjs";

const { values: opt } = parseArgs({ options: { keep: { type: "boolean" }, log: { type: "boolean" } } });
const NODE_BIN = join(root, "target/debug/alethio-node");
const WORKER = join(root, "apps/compute/dist/worker.js");
const WORKERD = join(root, "node_modules/.pnpm/node_modules/workerd/bin/workerd");
const ENDED = ["idle", "done", "failed", "cancelled"];
const results = [];
const expect = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
};

async function until(what, ms, f, every = 500) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

/** The relay on local workerd: the public socket (bridge, /machine) and the container-side one. */
function startRelay({ dir, port, secret, node, token, log }) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "worker.js"), readFileSync(WORKER));
  const text = (name, value) => `(name = "${name}", text = ${JSON.stringify(value)})`;
  writeFileSync(
    join(dir, "relay.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "relay", worker = .relay) ],
  sockets = [
    (name = "public", address = "127.0.0.1:${port}", http = (), service = "relay"),
    (name = "container", address = "127.0.0.1:${port + 1}", http = (), service = (name = "relay", entrypoint = "ToControlPlane")),
  ],
);
const relay :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "worker.js") ],
  compatibilityDate = "2026-11-01",
  bindings = [
    ${text("RELAY_SECRET", secret)}, ${text("NODE_1", `${node} ${token}`)}, ${text("TEST_CP_HOST", "127.0.0.1")}, ${text("TEST_NO_CONTAINER", "1")},
    (name = "BRIDGE", durableObjectNamespace = "BridgeDO"),
    (name = "MACHINE", durableObjectNamespace = "NodeContainer"),
  ],
  durableObjectNamespaces = [
    (className = "BridgeDO", uniqueKey = "alethio-relay-bridge", enableSql = true),
    (className = "NodeContainer", uniqueKey = "alethio-relay-machine", enableSql = true),
  ],
  durableObjectStorage = (inMemory = void),
);
`,
  );
  const proc = spawn(WORKERD, ["serve", join(dir, "relay.capnp"), "--experimental"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  for (const s of [proc.stdout, proc.stderr]) createInterface({ input: s }).on("line", (l) => (appendFileSync(join(dir, "relay.log"), `${l}\n`), log && console.log(`[relay] ${l}`)));
  return proc;
}

function cli(data, args, { input, env = {} } = {}) {
  const r = spawnSync(NODE_BIN, ["cloudflare", ...args, "--data", data], { input, encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  if (r.status !== 0) throw new Error(`cloudflare ${args[0]} exited ${r.status}: ${r.stderr.trim().slice(-300)}`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1));
}

async function main() {
  for (const f of [NODE_BIN, WORKER, WORKERD]) if (!existsSync(f)) throw new Error(`missing ${f}; see the header for the build steps`);
  const run = mkdtempSync(join(tmpdir(), "alethio-cf-relay-"));
  let port = 0;
  for (let i = 0; i < 20 && !port; i++) {
    const base = 19400 + Math.floor(Math.random() * 400) * 10;
    if ((await portsFree(base, 10)) === null) port = base;
  }
  if (!port) throw new Error("no ten free ports");
  const stack = await startStack({ run, port, nodeBin: NODE_BIN, log: opt.log });
  const procs = [];
  try {
    const cookie = await claimDevice(stack);
    const ctx = { stack, cookie };
    const macNode = readFileSync(join(stack.dirs.data, "node.sqlite")) && execFileSync(NODE_BIN, ["identity", "--data", stack.dirs.data], { encoding: "utf8" }).split(" ")[1];

    // The machine's node: enrolled with a code this computer mints, as setup does.
    const minted = await api(stack, cookie, "/api/pair/codes", { kind: "node" });
    const claim = await fetch(`${stack.cp.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: minted.body.code, kind: "node", name: "Cloudflare 1" }) }).then((r) => r.json());
    const secret = randomBytes(32).toString("base64url");
    const relayPort = port + 6;
    procs.push(startRelay({ dir: join(run, "relay"), port: relayPort, secret, node: claim.node, token: claim.token, log: opt.log }));
    await until("the relay", 20_000, () => fetch(`http://127.0.0.1:${relayPort}/health`).then((r) => r.ok, () => false));

    // This computer's node: the relay recorded as setup would, the machine on, the bridge running.
    const keyFile = join(run, "cf-test-key");
    const env = { ALETHIO_TEST_CF_KEY_FILE: keyFile };
    cli(stack.dirs.data, ["test-relay"], { input: JSON.stringify({ account: "0c143065ad1e9a14d10e122ac062f617", secret, url: `http://127.0.0.1:${relayPort}`, machines: [{ n: 1, node: claim.node, token: claim.token }] }), env });
    cli(stack.dirs.data, ["machine", "on", "1"], { env });
    await restartNode(stack, { env });

    // The Cloudflare machine itself: a second node whose control plane is the relay's container side.
    const m = { data: join(run, "cf-node/data"), work: join(run, "cf-node/work"), home: join(run, "cf-node/home") };
    for (const d of Object.values(m)) mkdirSync(d, { recursive: true });
    const menv = nodeEnvFor({ home: m.home, openaiUrl: stack.openai.url });
    const adopt = spawnSync(NODE_BIN, ["cloudflare", "adopt", "--data", m.data, "--cp", `http://127.0.0.1:${relayPort + 1}`, "--node", claim.node, "--name", "Cloudflare 1", "--token-stdin", "--work-root", m.work, "--node-bin", process.execPath, "--harness-dir", join(root, "apps/node/harness"), "--models", "deepseek-flash,openrouter/deepseek-v4.1-flash"], { input: claim.token, env: menv, encoding: "utf8" });
    if (adopt.status !== 0) throw new Error(`adopt: ${adopt.stderr}`);
    for (const p of ["deepseek", "openrouter"]) spawnSync(NODE_BIN, ["secrets", "set", `provider/${p}`, "--stdin", "--data", m.data], { input: `fake-key-${randomBytes(12).toString("hex")}`, env: menv });
    const cfNode = spawn(NODE_BIN, ["serve", "--data", m.data, "--features", "cloudflare_compute", "--local-port", String(port + 8), "--gateway-profile", stack.profilePath, "--plan-data", stack.planPath, "--claude-bin", "/nonexistent/claude", "--max-live-sessions", "2"], { env: menv, stdio: ["ignore", "ignore", "pipe"] });
    procs.push(cfNode);
    createInterface({ input: cfNode.stderr }).on("line", (l) => (appendFileSync(join(stack.dirs.logs, "cf-node.log"), `${l}\n`), opt.log && console.log(`[cf] ${l}`)));

    // r.online
    const caps = await until("the machine's hello through the relay", 90_000, () => nodeCapabilities(stack.dirs.cp, claim.node), 1000).catch(() => null);
    expect("r.online", !!caps && (caps.features ?? []).includes("cloudflare_compute"), caps ? `features ${caps.features}` : "no hello");
    const status = cli(stack.dirs.data, ["status"], { env });
    expect("r.bridge_live", status.live?.bridge === "connected" && status.live.running.includes(1), JSON.stringify(status.live));

    // r.refused: the container side answers only node routes.
    const refused = await fetch(`http://127.0.0.1:${relayPort + 1}/api/me`).then((r) => r.status);
    const noSecret = await fetch(`http://127.0.0.1:${relayPort}/machine/1/status`).then((r) => r.status);
    expect("r.refused", refused === 403 && noSecret === 401, `container /api/me ${refused}, public without secret ${noSecret}`);

    // A remote repo both machines can clone.
    const seed = join(run, "seed");
    mkdirSync(seed);
    writeFileSync(join(seed, "README.md"), "# demo\n");
    const genv = { PATH: process.env.PATH, HOME: stack.dirs.home, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.invalid", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.invalid" };
    for (const a of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "seed"]]) execFileSync("git", ["-C", seed, ...a], { env: genv });
    const put = await fetch(`${stack.cp.url}/api/repos/demo`, { method: "PUT", headers: { cookie, "content-type": "application/json", origin: stack.cp.url }, body: JSON.stringify({ trunk: "main" }) });
    if (put.status !== 200) throw new Error(`PUT /api/repos/demo ${put.status}`);
    execFileSync(NODE_BIN, ["repo", "push", "demo", "--dir", seed, "--trunk", "main", "--data", stack.dirs.data], { env: { PATH: process.env.PATH } });
    const repo = { provider: "remote", repo: "demo", base: "refs/heads/main" };

    // r.session: placed on the machine, over the relay's link and git path.
    const created = await api(stack, cookie, "/api/sessions", { client_request_id: `e2e-${randomBytes(6).toString("hex")}`, prompt: "Reply with the word READY.", node: claim.node, harness: "pi", model: "deepseek-flash", effort: null, repo, approval_floor: "none", nodes: [claim.node], on_offline: null, move_after_ms: null });
    if (created.status !== 200) throw new Error(`create on the machine ${created.status} ${JSON.stringify(created.body)}`);
    const sid = created.body.session;
    const s = await until("the machine's session to end", 180_000, async () => {
      const x = await summaryOf(ctx, sid);
      return x && ENDED.includes(x.state) ? x : null;
    }, 1000).catch(() => null);
    const events = s ? await eventsOf(ctx, sid) : [];
    const calls = modelCalls(events);
    const placement = events.find((e) => e.type === "placement")?.payload;
    expect("r.session", s?.state === "idle" || s?.state === "done", `state ${s?.state}, ${events.length} events, ${calls.length} model calls`);
    expect("r.session_priced", calls.length > 0 && calls.every((c) => c.status === 200 && c.cost && c.tokens), JSON.stringify(calls.map((c) => ({ status: c.status, cost: c.cost, outcome: c.outcome }))).slice(0, 300));
    expect("r.session_placed", (placement?.node ?? s?.node) === claim.node, `placed on ${placement?.node ?? s?.node} (${placement?.reason ?? "pinned"})`);

    // r.spawn: a tree on this computer spawns a child onto the machine.
    let spawned = false;
    const spawnReply = (body) => {
      const tools = (body?.tools ?? []).flatMap((t) => (t?.type === "namespace" ? t.tools ?? [] : [t]));
      const tool = tools.find((t) => /agents__spawn$/.test(t?.name ?? ""));
      if (spawned || !tool) return defaultReply(body);
      spawned = true;
      return { kind: "tool", call: { name: tool.name, args: { name: "kid", harness: "pi", model: "deepseek-flash", node: "Cloudflare 1", workspace: "fork", brief: { goal: "Reply KDONE.", acceptance: [{ id: "k1", text: "says KDONE" }], report: "one line", roster: [] } } } };
    };
    stack.openai.script(...Array.from({ length: 40 }, () => spawnReply));
    const tree = await api(stack, cookie, "/api/sessions", { client_request_id: `e2e-${randomBytes(6).toString("hex")}`, prompt: "Spawn one helper.", node: macNode, harness: "pi", model: "deepseek-flash", effort: null, repo, approval_floor: "none", nodes: [macNode, claim.node], on_offline: null, move_after_ms: null });
    if (tree.status !== 200) throw new Error(`tree create ${tree.status} ${JSON.stringify(tree.body)}`);
    const kid = await until("the child on the machine", 180_000, async () => {
      const list = (await api(stack, cookie, "/api/sessions")).body ?? [];
      return list.find((x) => x.tree?.root === tree.body.session && x.tree?.name === "kid") ?? null;
    }, 1000).catch(() => null);
    const kevents = kid ? await eventsOf(ctx, kid.session) : [];
    const kplace = kevents.find((e) => e.type === "placement")?.payload;
    const kidEnded = kid ? await until("the child to end", 180_000, async () => { const x = await summaryOf(ctx, kid.session); return x && ENDED.includes(x.state) ? x : null; }, 1000).catch(() => null) : null;
    expect("r.spawn", kplace?.node === claim.node && ["idle", "done"].includes(kidEnded?.state), kid ? `child placed on ${kplace?.node ?? "?"} (${kplace?.reason}), ended ${kidEnded?.state}` : `no child (spawn offered: ${spawned}; tools seen: ${[...new Set(stack.openai.requests.flatMap((q) => q.tool_names ?? []))].filter(Boolean).slice(0, 40).join(",")})`);

    // r.off: the user's switch stops the machine and the bridge lets go.
    cli(stack.dirs.data, ["machine", "off", "1"], { env });
    const off = await until("the bridge to stop the machine", 30_000, () => {
      const st = cli(stack.dirs.data, ["status"], { env });
      return st.live && !st.live.running.includes(1) ? st : null;
    }, 1000).catch(() => null);
    expect("r.off", !!off, JSON.stringify(off?.live ?? null));
  } finally {
    for (const p of procs) if (p.exitCode === null) p.kill("SIGTERM");
    await stack.stop();
    if (!opt.keep) rmSync(run, { recursive: true, force: true });
    else console.log(`kept ${run}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `FAIL ${failed.length} of ${results.length}` : `PASS all ${results.length}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => {
  console.error(`ERROR ${e.message}`);
  process.exitCode = 1;
});
