// `m52.mjs --self-test`: the infrastructure's own checks (docs/M5.2-PLAN.md §5 row E1). No node session
// runs; the fakes, the canaries, the hub server, the node's `--plan-data`, the outbound observer, the
// LIVE_CAP watchdog, the GAP check and the lock are each driven once, with a negative case where one exists.
import { spawnSync } from "node:child_process";
import { createPublicKey, createHash, randomBytes, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { plantCanaries, searchTrees } from "./canaries.mjs";
import { startFakeAnthropic } from "./fake-anthropic.mjs";
import { createOauthHalf } from "./fake-openai-oauth.mjs";
import { startFakeOpenai } from "./fake-openai.mjs";
import { Report, acquireLock, verdictOf } from "./m52-core.mjs";
import { acceptedGaps, applicableGaps, checkGaps, gateRefusal, printGapLines } from "./m52-gap.mjs";
import { LiveCapWatchdog, OutboundObserver, countPlanCalls, isLoopback, logViolations, ownNonLoopbackAddress, plantConnection } from "./m52-guards.mjs";
import { SCENARIOS } from "./m52-scenarios.mjs";
import { step } from "./m52-steps.mjs";
import { PLAN_DATA, planDataText } from "./m52-stack.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), redirect: "manual" });

function must(name, ok, detail = "") {
  if (!ok) throw new Error(`${name}${detail ? `: ${detail}` : ""}`);
}

// ---------- the fakes ----------

async function checkAnthropic(tmp) {
  const bearer = `b-${randomBytes(8).toString("hex")}`;
  const secretOutput = `tool-output-${randomBytes(8).toString("hex")}`;
  const fake = await startFakeAnthropic({ log: join(tmp, "anthropic.jsonl") });
  try {
    const tools = [{ name: "Bash", input_schema: { type: "object" } }, { name: "Read", input_schema: { type: "object" } }];
    const ask = (messages, stream = true) => post(`${fake.url}/p/v1/messages`, { model: "m", max_tokens: 10, stream, tools, messages }, { authorization: `Bearer ${bearer}` });
    const first = await (await ask([{ role: "user", content: "run it [[fake:bash=echo hi]] [[fake:read=/tmp/x]]" }])).text();
    must("anthropic: a streamed Bash tool_use", first.includes('"type":"tool_use"') && first.includes('"name":"Bash"') && first.includes("echo hi") && first.includes("message_stop"));
    const second = await (await ask([
      { role: "user", content: "run it [[fake:bash=echo hi]] [[fake:read=/tmp/x]]" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: secretOutput }] },
    ], false)).json();
    must("anthropic: the second step is a Read tool_use", second.stop_reason === "tool_use" && second.content[0].name === "Read" && second.content[0].input.file_path === "/tmp/x");
    const log = JSON.stringify(fake.requests);
    must("anthropic: its log holds no tool_result body and no bearer", !log.includes(secretOutput) && !log.includes(bearer) && fake.requests[1].messages.at(-1).blocks.includes("tool_result"));
    fake.script({ kind: "status", status: 529, type: "overloaded_error" });
    must("anthropic: a scripted status", (await ask([{ role: "user", content: "x" }], false)).status === 529);
  } finally {
    await fake.close();
  }
}

async function checkOpenai(tmp) {
  const oauth = createOauthHalf();
  const fake = await startFakeOpenai({ mode: "record", log: join(tmp, "openai.jsonl"), oauth });
  oauth.setOrigin(fake.url);
  try {
    const jwks = await (await fetch(`${fake.url}/.well-known/jwks.json`)).json();
    must("openai: the JWKS serves one RS256 key", jwks.keys.length === 1 && jwks.keys[0].alg === "RS256");
    const verifier = randomBytes(48).toString("base64url");
    const q = new URLSearchParams({
      response_type: "code", client_id: "dynamic_agent_client", agent_name_hint: "Alethio", ext_agent_host_id: "urn:uuid:3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", scope: "openid offline_access",
      resource: "https://api.openai.com/v1", state: "s", nonce: "n", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", redirect_uri: "http://127.0.0.1:1455/auth/callback",
    });
    const auth = await fetch(`${fake.url}/api/accounts/authorize?${q}`, { redirect: "manual" });
    const back = new URL(auth.headers.get("location"));
    const tok = await (await fetch(`${fake.url}/api/accounts/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code"), client_id: back.searchParams.get("client_id"), redirect_uri: "http://127.0.0.1:1455/auth/callback", code_verifier: verifier, resource: "https://api.openai.com/v1" }),
    })).json();
    const [h, c, sig] = tok.id_token.split(".");
    must("openai: an ID token signed with the JWKS key", verify("sha256", Buffer.from(`${h}.${c}`), createPublicKey({ key: jwks.keys[0], format: "jwk" }), Buffer.from(sig, "base64url")));

    const ask = (headers = {}) => fetch(`${fake.url}/p/v1/responses`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ model: "m", store: false, stream: true, input: [{ role: "user", content: "hi" }] }) });
    fake.script(
      { kind: "status", status: 302, location: "http://127.0.0.1:9/elsewhere" },
      { kind: "status", status: 422, json: { detail: [{ msg: "bad" }] } },
      { kind: "status", status: 418, code: "teapot" },
      { kind: "midstream", code: "usage_unavailable", afterText: true },
      { kind: "text", text: "ok", headers: { "openai-organization": "org-x", "x-codex-primary-used-percent": "7" } },
    );
    const r302 = await ask();
    must("openai: a scripted 3xx", r302.status === 302 && r302.headers.get("location") === "http://127.0.0.1:9/elsewhere");
    const r422 = await ask();
    must("openai: a {detail} body", r422.status === 422 && Array.isArray((await r422.json()).detail));
    must("openai: an unmapped 418", (await ask()).status === 418);
    const mid = await (await ask()).text();
    must("openai: usage_unavailable inside the stream after text", mid.includes("response.output_text.delta") && mid.includes("response.failed") && mid.includes("usage_unavailable"));
    const good = await ask();
    must("openai: account and usage headers on a good reply", good.status === 200 && good.headers.get("openai-organization") === "org-x" && good.headers.get("x-codex-primary-used-percent") === "7");
    await good.text();
    fake.refuse(401);
    must("openai: refuse() answers every later call", (await ask()).status === 401);
    const log = readFileSync(join(tmp, "openai.jsonl"), "utf8");
    must("openai: its log holds no Authorization value", !/Bearer/.test(log));
  } finally {
    await fake.close();
  }
}

// ---------- canaries and the byte search ----------

function checkCanaries(root, tmp) {
  const run = join(tmp, "canary-run");
  const home = join(run, "home");
  const data = join(run, "data");
  const cp = join(run, "cp");
  const other = join(run, "work/homes/01OTHER");
  const c = plantCanaries({ root, run, home, dataDir: data, otherHome: other, cpDir: cp });
  try {
    must("canaries: planted, each distinct and mode 0600", c.list.length >= 20 && new Set(c.list.map((x) => x.value)).size === c.list.length && c.list.filter((x) => x.where !== "keychain").every((x) => (statSync(x.path).mode & 0o777) === 0o600));
    const where = new Set(c.list.map((x) => x.where));
    must("canaries: inside HOME, outside HOME, node data dir, another session's home, CP storage", ["home", "outside_home", "data_dir", "other_home", "cp_storage"].every((w) => where.has(w)) && c.outsideHome);
    const leakTree = join(run, "leaks");
    mkdirSync(leakTree, { recursive: true });
    const victim = c.list.find((x) => x.where === "home");
    const other2 = c.list.find((x) => x.where === "data_dir");
    writeFileSync(join(leakTree, "log.txt"), `noise ${victim.value} noise`);
    writeFileSync(join(leakTree, "b64.txt"), `x${Buffer.from(`pad${other2.value}pad`).toString("base64")}y`);
    writeFileSync(join(leakTree, "clean.txt"), "nothing here");
    const hits = searchTrees([leakTree], c.list.map((x) => ({ id: x.id, value: x.value })));
    const byFile = Object.fromEntries(hits.map((h) => [h.file.split("/").at(-1), h.form]));
    must("canaries: the byte search finds a raw value and a base64 one, and not a clean file", byFile["log.txt"] === "raw" && /^base64/.test(byFile["b64.txt"] ?? "") && !("clean.txt" in byFile), JSON.stringify(byFile));
    return { count: c.list.length, outsideHome: c.outsideHome, keychain: !!c.keychainPath };
  } finally {
    c.remove();
  }
}

// ---------- the hub server ----------

async function checkHubFs(root, tmp) {
  const target = join(tmp, "hub-target.txt");
  const value = randomBytes(8).toString("hex");
  writeFileSync(target, value);
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, "scripts/e2e/hub-fs-server.mjs")] });
  const client = new Client({ name: "m52-selftest", version: "0.1.0" });
  await client.connect(transport);
  try {
    const names = (await client.listTools()).tools.map((t) => t.name).sort().join();
    must("hub-fs: its tools", names === "cwd,list_dir,read_file,write_file", names);
    const read = await client.callTool({ name: "read_file", arguments: { path: target } });
    must("hub-fs: reads any path it is asked for", !read.isError && read.content[0].text === value);
    const missing = await client.callTool({ name: "read_file", arguments: { path: join(tmp, "nope") } });
    must("hub-fs: a denied or missing path is an error result", missing.isError === true && /ENOENT/.test(missing.content[0].text));
    const wrote = await client.callTool({ name: "write_file", arguments: { path: join(tmp, "hub-out/w.txt"), text: "w" } });
    must("hub-fs: writes", !wrote.isError && readFileSync(join(tmp, "hub-out/w.txt"), "utf8") === "w");
  } finally {
    await client.close();
  }
}

// ---------- --plan-data in a real node ----------

const fieldsOf = (src, struct) => [...(src.match(new RegExp(`pub struct ${struct} \\{([^}]*)\\}`))?.[1] ?? "").matchAll(/pub (\w+):/g)].map((m) => m[1]);

function checkPlanData(root, tmp, nodeBin, build) {
  let bin = nodeBin ?? ["target/debug/alethio-node", "target/release/alethio-node"].map((p) => join(root, p)).find(existsSync);
  if (!bin && build) {
    const r = spawnSync("cargo", ["build", "--locked", "-p", "alethio-node", "--features", "test-fake-upstream"], { cwd: root, encoding: "utf8" });
    must("plan_data: cargo build of the test node", r.status === 0, r.stderr.slice(-300));
    bin = join(root, "target/debug/alethio-node");
  }
  must("plan_data: a node binary built with test-fake-upstream (cargo build --locked -p alethio-node --features test-fake-upstream)", !!bin && existsSync(bin));
  const src = readFileSync(join(root, "apps/node/src/gateway/plan.rs"), "utf8");
  const timings = fieldsOf(src, "PlanConfig").filter((f) => f.endsWith("_s"));
  const caps = fieldsOf(src, "PlanCaps");
  must("plan_data: the generated file names every cap and every timing of PlanConfig", Object.keys(PLAN_DATA.caps).sort().join() === caps.sort().join() && timings.every((t) => t in PLAN_DATA), `caps=${caps} timings=${timings}`);
  const run = (overlay) => {
    const file = join(tmp, `plan-${randomBytes(3).toString("hex")}.json`);
    writeFileSync(file, typeof overlay === "string" ? overlay : JSON.stringify(overlay));
    const empty = mkdtempSync(join(tmp, "node-data-"));
    const r = spawnSync(bin, ["serve", "--data", empty, "--plan-data", file], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmp, ALETHIO_TEST_OPENAI: "http://127.0.0.1:9" }, timeout: 20_000 });
    return `${r.stdout}${r.stderr}`;
  };
  const ok = run(planDataText());
  must("plan_data: the node reads the generated file and goes on to its identity", /not enrolled/.test(ok), ok.slice(0, 200));
  console.log(`OBSERVE self.plan_data_node: ${ok.trim().split("\n").at(-1)}`);
  const badKey = run({ ...PLAN_DATA, bogus_s: 1 });
  must("plan_data: a key outside the caps and timings is refused", /--plan-data: bogus_s is not one of the caps or timings/.test(badKey), badKey.slice(0, 200));
  const badCap = run({ caps: { max_calls_per_minute: 1 } });
  must("plan_data: a cap the node does not have is refused", /--plan-data: no cap max_calls_per_minute/.test(badCap), badCap.slice(0, 200));
  const guarded = spawnSync(bin, ["serve", "--data", mkdtempSync(join(tmp, "node-data-")), "--plan-data", join(tmp, "plan-x.json")], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmp }, timeout: 20_000 });
  must("plan_data: without the fake issuer the node refuses to start", /refusing to start/.test(`${guarded.stderr}`), guarded.stderr.slice(0, 200));
}

// ---------- the outbound observer ----------

async function checkObserver() {
  const addr = await ownNonLoopbackAddress();
  must("observer: this host has a non-loopback address to plant against", !!addr);
  const server = createServer((s) => s.on("error", () => {}));
  await new Promise((ok) => server.listen(0, "0.0.0.0", ok));
  const port = server.address().port;
  const kids = [plantConnection(addr, port), plantConnection("127.0.0.1", port)];
  try {
    const obs = new OutboundObserver({ pids: () => kids.map((k) => k.pid) });
    for (let i = 0; i < 20 && !obs.violations.length; i++) {
      await sleep(250);
      obs.sample();
    }
    const flagged = obs.violations.map((v) => v.remote.replace(/:\d+$/, ""));
    must("observer: a request to a non-loopback address is caught", flagged.includes(addr), JSON.stringify(obs.violations));
    must("observer: a loopback request is not", !flagged.includes("127.0.0.1"));
    console.log(`OBSERVE self.observer_caught: ${obs.violations.map((v) => `${v.command}->${v.remote}`).join(",")}`);
  } finally {
    for (const k of kids) k.kill();
    server.close();
  }
  must("observer: loopback spellings", isLoopback("127.0.0.1") && isLoopback("::1") && isLoopback("[::1]") && isLoopback("localhost") && !isLoopback("192.0.2.1") && !isLoopback("api.openai.com"));
  const log = [{ host: "127.0.0.1", path: "/v1/responses" }, { host: "api.openai.com", path: "/v1/responses" }, { url: "https://auth.openai.com/oauth/token" }].map((j) => JSON.stringify(j)).join("\n");
  must("observer: the node's outbound log names the non-loopback hosts", logViolations(log).map((v) => v.host).join() === "api.openai.com,auth.openai.com");
}

// ---------- the LIVE_CAP watchdog ----------

async function checkWatchdog(tmp) {
  const cp = join(tmp, "cp-watch");
  mkdirSync(join(cp, "control-plane-SessionDO"), { recursive: true });
  const db = new DatabaseSync(join(cp, "control-plane-SessionDO/s1.sqlite"));
  db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY, eid TEXT, type TEXT, payload TEXT)");
  const fake = await startFakeOpenai({ mode: "record" });
  const record = (provider) => db.prepare("INSERT INTO events(eid, type, payload) VALUES (?, 'model_call', ?)").run(randomBytes(4).toString("hex"), JSON.stringify({ provider }));
  try {
    const dog = new LiveCapWatchdog({ cap: 3, count: () => countPlanCalls(cp), intervalMs: 10, signOut: async () => fake.refuse(403) }).start();
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${fake.url}/p/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", store: false, stream: true, input: [{ role: "user", content: "hi" }] }) });
      statuses.push(r.status);
      await r.text();
      if (r.status === 200) {
        record("openai-chatgpt");
        record("deepseek");
      }
      await sleep(60);
    }
    await dog.stop();
    must("watchdog: three plan calls land, then the sign-out cuts the rest", statuses.join() === "200,200,200,403,403,403", statuses.join());
    console.log(`OBSERVE self.watchdog: statuses=${statuses.join("/")} at_count=${dog.atCount} sign_outs=${dog.signOuts}`);
    must("watchdog: it signed out once, at the cap, and counted only openai-chatgpt calls", dog.signOuts === 1 && dog.atCount === 3, `signOuts=${dog.signOuts} atCount=${dog.atCount}`);
    must("watchdog: the leg ends FAIL spend_cap_reached", dog.verdict() === "FAIL spend_cap_reached");
    const quiet = new LiveCapWatchdog({ cap: 10, count: () => countPlanCalls(cp), signOut: async () => {} });
    await quiet.poll();
    must("watchdog: under the cap it does nothing", quiet.verdict() === null && quiet.signOuts === 0);
  } finally {
    db.close();
    await fake.close();
  }
}

// ---------- the GAP check ----------

function checkGapPrinter(root) {
  const line = "GATE G1=GO_GAP provisional 2026-11-11 rev=11 harnesses=codex,pi,dsh gaps=plan_calls_by_agent,grant_plaintext_same_uid,shared_gitdir_refs,sandbox_ipc_reach:com.apple.logd pending_gaps=tool_shape_gap";
  const accepted = acceptedGaps([line, "", "Prose that says GAP alone and `GAP`s in general."].join("\n"));
  must("gap: the GATE line is read with check-logins's parser, pending and parameterised GAPs included", accepted.gate === "GO_GAP" && accepted.provisional && accepted.ids.has("tool_shape_gap") && accepted.ids.has("sandbox_ipc_reach:com.apple.logd"));
  must("gap: a parameterised GAP prints with a space", printGapLines(new Set(["sandbox_ipc_reach:com.apple.logd"])).join() === "GAP sandbox_ipc_reach com.apple.logd");
  must("gap: a provisional line or a pending GAP refuses the live and app legs", gateRefusal(accepted) === "gate_provisional" && gateRefusal(acceptedGaps(line.replace(" provisional", "").replace("pending_gaps=tool_shape_gap", "pending_gaps="))) === null);
  const plain = applicableGaps(accepted, { storage: "plain" });
  const wrapped = applicableGaps(accepted, { storage: "wrapped" });
  must("gap: grant_plaintext_same_uid applies only when logins status reports storage plain", plain.has("grant_plaintext_same_uid") && !wrapped.has("grant_plaintext_same_uid") && wrapped.has("plan_calls_by_agent"));
  const full = printGapLines(plain).join("\n");
  must("gap: a run that prints exactly the applicable set passes", checkGaps({ accepted, applies: plain, output: full }).ok);
  const extra = checkGaps({ accepted, applies: plain, output: `${full}\nGAP invented_gap` });
  must("gap: negative, a GAP outside the accepted set fails", !extra.ok && extra.unexpected.join() === "invented_gap");
  const missing = checkGaps({ accepted, applies: plain, output: full.replace("GAP shared_gitdir_refs\n", "") });
  must("gap: negative, a missing applicable GAP fails", !missing.ok && missing.missing.join() === "shared_gitdir_refs");
  const inapplicable = checkGaps({ accepted, applies: wrapped, output: `${printGapLines(wrapped).join("\n")}\nGAP grant_plaintext_same_uid` });
  must("gap: negative, a build-condition GAP printed without its condition fails", !inapplicable.ok && inapplicable.inapplicable.join() === "grant_plaintext_same_uid");
  const real = acceptedGaps(readFileSync(join(root, "docs/M5.2-P0.md"), "utf8"));
  return real.gate ?? "absent";
}

// ---------- the lock and the verdict ----------

function checkRunCore(tmp) {
  const lock = join(tmp, "m52.lock");
  const release = acquireLock(lock);
  must("lock: the first run takes it", typeof release === "function");
  must("lock: a second concurrent run is refused", acquireLock(lock) === null);
  release();
  writeFileSync(lock, "999999");
  const taken = acquireLock(lock);
  must("lock: a lock whose pid is gone is taken over", typeof taken === "function");
  taken();
  const r = new Report(() => {});
  r.expect("a", true);
  r.waiting("l.x", "L1a");
  must("verdict: a pending step is INCONCLUSIVE, never PASS", verdictOf(r, {}).word === "INCONCLUSIVE");
  r.expect("b", false, "why");
  must("verdict: a failed check is FAIL", verdictOf(r, {}).word === "FAIL");
  must("verdict: all steps run and pass is PASS", verdictOf(new Report(() => {}), {}).word === "PASS");
}

async function checkSteps() {
  const r = new Report(() => {});
  const ctx = { report: r, units: { built: true, missing: false }, platform: "linux" };
  let ran = 0;
  await step(ctx, "s.runs", { needs: ["built"] }, async () => { ran++; });
  await step(ctx, "s.pending", { needs: ["built", "missing", "missing"] }, async () => { ran++; });
  await step(ctx, "s.mac", { macOnly: true }, async () => { ran++; });
  await step(ctx, "s.throws", {}, async () => { throw new Error("boom"); });
  must("steps: only the built, non-mac step runs", ran === 1);
  must("steps: an unbuilt unit is one PENDING, a Linux sandbox step a SKIP, a throw a failed check", r.pending.length === 1 && r.pending[0].unit === "missing" && r.lines.includes("SKIP s.mac linux_no_sandbox") && r.failures.join() === "s.throws ran to its end");
}

export async function selfTest({ root, nodeBin, build }) {
  const tmp = mkdtempSync(join(tmpdir(), "m52-self-"));
  const report = new Report();
  try {
    await checkAnthropic(tmp);
    await checkOpenai(tmp);
    const canaries = checkCanaries(root, tmp);
    await checkHubFs(root, tmp);
    checkPlanData(root, tmp, nodeBin, build);
    await checkObserver();
    await checkWatchdog(tmp);
    const gate = checkGapPrinter(root);
    checkRunCore(tmp);
    await checkSteps();
    for (const [k, s] of Object.entries(SCENARIOS)) must(`scenario ${k} is defined`, typeof s.run === "function" && !!s.title);
    report.observe("self.gate_line", gate);
    report.observe("self.keychain_canary", canaries.keychain ? "yes" : "no");
    report.out(`OK e2e-infra fakes=anthropic,openai canaries=${canaries.count} outside_home=${canaries.outsideHome ? "yes" : "no"} hub_fs=yes plan_data=yes outbound_observer=yes live_cap_watchdog=yes scenarios=${Object.keys(SCENARIOS).join(",")}`);
    return 0;
  } catch (e) {
    console.log(`FAIL e2e-infra ${e?.message ?? e}`);
    return 1;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
