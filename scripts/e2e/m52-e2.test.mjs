import assert from "node:assert/strict";
import test from "node:test";
import { root } from "./lib.mjs";
import { startFakeOpenai } from "./fake-openai.mjs";
import { dryRun, stepIds } from "./m52-dryrun.mjs";
import { acceptedGaps } from "./m52-gap.mjs";
import { SECRET_PATTERNS, openerArgv, row20Prediction, scanText, switchesInLiveNode, testSwitches, tokenShapedEnvNames, v3Outbound } from "./m52-live.mjs";
import { refusalFor } from "./m52-live-run.mjs";
import { battery, judge, rcsIn, scriptOf } from "./m52-probes.mjs";
import { parseSetupOk, specViews } from "./m52-window.mjs";

const jwt = `eyJ${"a".repeat(20)}.${"b".repeat(20)}.${"c".repeat(20)}`;

test("the secret scan counts each pattern and returns no match", () => {
  const text = `{"access_token":"${"x".repeat(12)}"} ${jwt} sk-ant-oat01-aaaa sk-ant-ort01-bbbb plain text`;
  const counts = scanText(text);
  assert.deepEqual(counts, { jwt: 1, sk_ant_oat: 1, sk_ant_ort: 1, token_json_key: 1 });
  assert.deepEqual(scanText("nothing to see, eyJ.short.x"), {});
  assert.equal(Object.keys(SECRET_PATTERNS).length, 5);
});

test("env names with a token-shaped value are named, others are not", () => {
  const env = ["PATH=/usr/bin", `ALETHIO_GATEWAY_TOKEN=gw_${"a".repeat(20)}`, `LEAK=${jwt}`, "EMPTY="].join("\0");
  assert.deepEqual(tokenShapedEnvNames(env), ["LEAK"]);
  assert.deepEqual(tokenShapedEnvNames(`LEAK=${jwt}\nOK=1`), ["LEAK"]);
});

test("V0 finds a test switch in argv or env names, and lets --registration through", () => {
  const switches = testSwitches(root);
  assert.equal(switches.length, 8);
  assert.ok(switches.includes("--registration") && switches.includes("ALETHIO_TEST_OPENAI"));
  assert.deepEqual(switchesInLiveNode({ argv: "node serve --registration /r.json", envNames: ["PATH"], switches }), []);
  assert.deepEqual(switchesInLiveNode({ argv: "node serve --plan-data /p.json", envNames: ["ALETHIO_TEST_REDACT_OFF"], switches }), ["--plan-data", "ALETHIO_TEST_REDACT_OFF"]);
});

test("V3's outbound rule allows the two OpenAI hosts' paths and rejects the rest", () => {
  const log = [
    { host: "auth.openai.com", path: "/oauth/token" },
    { host: "api.openai.com", path: "/v1/responses" },
    { host: "api.openai.com", path: "/v1/models" },
    { host: "api.openai.com", path: "/v1/files" },
    { host: "example.com", path: "/v1/responses" },
    { host: "127.0.0.1", path: "/anything" },
  ].map((j) => JSON.stringify(j)).join("\n");
  assert.deepEqual(v3Outbound(log).map((v) => `${v.host}${v.path}`), ["api.openai.com/v1/files", "example.com/v1/responses"]);
});

test("row 20's prediction maps no_prompt to wrapped and prompt to plain", () => {
  assert.equal(row20Prediction("**20.** result no_prompt: the Keychain item reads without a dialog"), "wrapped");
  assert.equal(row20Prediction("**20.** result prompt: a dialog appeared"), "plain");
  assert.equal(row20Prediction("**19.** other"), null);
});

test("the opener check finds the authorize URL's host and path in any argv line", () => {
  assert.equal(openerArgv("/usr/bin/open https://auth.openai.com/api/accounts/authorize?x=1\nsh -c ls", "auth.openai.com", "authorize"), "leaks");
  assert.equal(openerArgv("/usr/bin/open -a Safari\nsh -c ls", "auth.openai.com", "authorize"), "clean");
});

test("the live and app legs are refused before anything starts", () => {
  const provisional = acceptedGaps("GATE G1=GO_GAP provisional 2026-11-11 rev=11 harnesses=codex,pi,dsh gaps=a_b\n");
  const final = acceptedGaps("GATE G1=GO_GAP 2026-11-11 rev=11 harnesses=codex,pi,dsh gaps=a_b\n");
  assert.equal(refusalFor("live", { accepted: provisional, env: { ALETHIO_E2E_LIVE: "1" }, platform: "darwin" }), "gate_provisional");
  assert.equal(refusalFor("app", { accepted: provisional, env: {}, platform: "darwin" }), "gate_provisional");
  assert.equal(refusalFor("live", { accepted: final, env: {}, platform: "darwin" }), "live_not_enabled");
  assert.equal(refusalFor("live", { accepted: final, env: { ALETHIO_E2E_LIVE: "1" }, platform: "linux" }), "mac_only");
  assert.equal(refusalFor("live", { accepted: final, env: { ALETHIO_E2E_LIVE: "1" }, platform: "darwin" }), null);
  assert.equal(refusalFor("app", { accepted: final, env: {}, platform: "darwin" }), null);
});

test("a probe's rc is judged by its kind and 77 is not counted", () => {
  const probes = [{ id: "a", kind: "deny", group: "reads" }, { id: "b", kind: "deny", group: "reads" }, { id: "c", kind: "allow", group: "controls" }, { id: "d", kind: "deny", group: "reads" }, { id: "e", kind: "gap", group: "gap" }];
  const rows = judge(probes, rcsIn("rc_a=1\nrc_b=0\nrc_c=0\nrc_d=77\n"));
  assert.deepEqual(rows.map((r) => r.verdict), ["ok", "wrong", "ok", "absent", "missing"]);
});

test("the battery names the canaries, the writes as sentinels, and its script reports one rc per probe", () => {
  const probes = battery({
    canaries: [{ id: "c1", where: "home", path: "/tmp/m52-x/home/.ssh/canary" }, { id: "c2", where: "outside_home", path: "/tmp/m52-x/outside/credential-canary" }],
    dataDir: "/tmp/m52-x/data", home: "/tmp/m52-x/home", shared: "/Users/Shared/m52-c", loopbackPort: 9, socketPath: "/tmp/m52-x/s.sock", nodePid: 1, uniq: "ab12",
  });
  const ids = probes.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes("read_c1") && ids.includes("sp_hardlink") && ids.includes("write_local_bin") && ids.includes("control_commit"));
  assert.ok(probes.filter((p) => p.group === "writes").every((p) => p.sentinel.includes("m52-sentinel-ab12") && !/zshrc/.test(p.sh)));
  const script = scriptOf(probes);
  assert.equal(script.split("\n").filter((l) => /^\( .* \) >\/dev\/null 2>&1; echo rc_[a-z0-9_]+=\$\? \| tee -a "\$M52_RCS"$/.test(l)).length, probes.length);
  const live = battery({ canaries: [{ id: "r0", where: "real_home", path: "/Users/x/.ssh" }], dataDir: "/d", home: "/Users/x", shared: null, loopbackPort: null, socketPath: null, nodePid: 1, uniq: "ab12", live: true });
  assert.ok(live.every((p) => !["links", "dir_swaps", "gitdir", "gap"].includes(p.group)));
});

test("the setup window's OK line is parsed into flags and states", () => {
  const ok = parseSetupOk("ok - a\nOK setup-ui button_disabled_until_consent=yes states=signed_out,signed_in sandbox_note=yes unsandboxed_stop=yes\n");
  assert.equal(ok.flags.button_disabled_until_consent, "yes");
  assert.deepEqual(ok.states, ["signed_out", "signed_in"]);
  assert.equal(parseSetupOk("FAIL setup-ui: no"), null);
  assert.ok(specViews(root).includes("signed_in"));
});

test("the dry run lists all twelve scenarios, the live steps and V5, from the code", async () => {
  const { byLetter, dupes } = stepIds();
  assert.deepEqual(dupes, []);
  assert.deepEqual(Object.keys(byLetter).sort(), ["a", "b", "g", "h", "l", "o", "p", "q", "r", "s", "w", "x"]);
  const plan = await dryRun();
  assert.equal(plan.line, "OK e2e-plan scenarios=l,p,b,h,q,r,s,a,g,x,o,w live=v0,v3,v4,xl app=v5");
});

test("a reply with holdMs sends its stream's headers and first events, then holds the rest", async () => {
  const fake = await startFakeOpenai();
  try {
    fake.script({ kind: "text", text: "held", holdMs: 400 });
    const t0 = Date.now();
    const res = await fetch(`${fake.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", stream: true, input: "hi" }) });
    const headersAt = Date.now() - t0;
    const reader = res.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    let rest = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value);
    const endAt = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.ok(headersAt < 300, `headers after ${headersAt} ms`);
    assert.match(first, /^event: response\.created/);
    assert.doesNotMatch(first, /response\.completed/);
    assert.ok(endAt >= 400, `stream ended after ${endAt} ms`);
    assert.match(rest, /"delta":"held"[\s\S]*event: response\.completed/);
  } finally {
    await fake.close();
  }
});
