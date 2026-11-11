import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CASES, markers, shellCall, startFakeOpenai } from "../e2e/fake-openai.mjs";
import { breaksDiff, leafDiff, liveToken, plan } from "./m52-probe.mjs";
import { kindOutcome } from "./m52/row20.mjs";
import { appleEventMarker, markerOutcome, markerScript, parseProcinfo, row14Outcome, row22Outcome, tally } from "./m52/rows-sandbox.mjs";
import { byTurn, row10Replay, row9Lists, unionShape } from "./m52/rows-wire.mjs";
import { DRAFT, layout, nodeDirsFor, params, runDir, sandboxed } from "./m52/sandbox.mjs";

const PROBE = join(import.meta.dirname, "m52-probe.mjs");
const HERMETIC = ["6a", "14", "22", "11", "9", "10", "19", "18", "12", "15", "16"].sort();

test("the default run is every hermetic row, and lists consent, live and user rows as pending", () => {
  const p = plan({});
  assert.deepEqual([...p.run].sort(), HERMETIC);
  assert.deepEqual(
    p.pending.map((r) => `${r.id}:${r.why}`),
    ["13:pending_consent", "17:pending_consent", "20:pending_consent", "L1:pending_live", "L2:pending_live", "L3:pending_live", "L4:pending_live", "L5:pending_live", "L6:pending_live", "T1:pending_user"],
  );
});

test("--live without the day's consent token is refused, naming the missing consent", () => {
  const day = new Date(2026, 10, 10);
  assert.match(plan({ live: true }, day).refuse, /^missing_consent: --live needs --live-consent m52-live-2026-11-10/);
  assert.match(plan({ live: true, liveConsent: "m52-live-2026-11-09" }, day).refuse, /^missing_consent/);
  assert.deepEqual(plan({ live: true, liveConsent: "m52-live-2026-11-10" }, day).run, ["L1", "L2", "L3", "L4", "L5", "L6"]);
});

test("--consent adds rows 13, 17 and 20; --generated takes only rows 13, 14, 17 and 22", () => {
  assert.deepEqual(plan({ consent: true, rows: ["13", "17", "20", "9"] }).run, ["9", "13", "17", "20"]);
  assert.deepEqual(plan({ rows: ["13"] }).pending, [{ id: "13", why: "pending_consent" }]);
  assert.equal(plan({ generated: true }).refuse, "generated_rows: --generated runs only --rows 13,14,17,22 or a subset");
  assert.equal(plan({ generated: true, rows: ["22", "9"] }).refuse, "generated_rows: --generated runs only --rows 13,14,17,22 or a subset");
  assert.deepEqual(plan({ generated: true, consent: true, rows: ["13", "14", "17", "22"] }).run, ["14", "22", "13", "17"]);
  assert.deepEqual(plan({ generated: true, rows: ["13", "14"] }), { run: ["14"], pending: [{ id: "13", why: "pending_consent" }] });
  assert.match(plan({ rows: ["99"] }).refuse, /^unknown_rows: 99/);
});

test("leafDiff names each probe whose outcome differs, and breaksDiff the names in one list only", () => {
  assert.deepEqual(leafDiff({ a: { x: "denied", y: "ran" }, b: "denied" }, { a: { x: "denied", y: "denied" }, b: "denied", c: "ran" }), ["a/y", "c"]);
  assert.deepEqual(leafDiff({ a: { x: "denied" } }, { a: { x: "denied" } }), []);
  assert.equal(breaksDiff(["pip_download", "cargo_fetch"], ["pip_download"]), "cargo_fetch");
  assert.equal(breaksDiff([], ["pip_download"]), "pip_download");
  assert.equal(breaksDiff([], []), "none");
});

test("nodeDirsFor reads the session, its gitdir kind and the network from a row's parameters", () => {
  const base = { HOME: "/h", HOME_READABLE0: "/h/.local/bin", DATA_DIR: "/h/d", WORK_ROOT: "/w", CRED_OUTSIDE: "/c", USER_TEMP: "/t", USER_CACHE: "/k", CP_DIR: "/cp", SESSION_HOME: "/w/homes/s1", WORKTREE: "/w/worktrees/s1", NET: "any" };
  assert.deepEqual(nodeDirsFor({ ...base, GITDIR: "/w/worktrees/s1/.git" }), { home: "/h", data_dir: "/h/d", work_root: "/w", harness_dir: "/h/.local/bin", cp_storage: "/cp", user_temp: "/t", user_cache: "/k", credential_env: ["/c"], session: "s1", repo: null, network: "any" });
  const wt = nodeDirsFor({ ...base, GITDIR: "/w/repos/origin/.git", NET: "loopback", HARNESS_DIR: "/r/apps/node/harness" });
  assert.deepEqual([wt.repo, wt.network, wt.harness_dir], ["origin", "loopback_only", "/r/apps/node/harness"]);
});

test("the CLI exits 2 on --live without consent and starts nothing", () => {
  const r = spawnSync(process.execPath, [PROBE, "--live"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 2);
  assert.equal(r.stdout.trim(), `PROBE_M52 refused missing_consent: --live needs --live-consent ${liveToken()}, passed only after the user's yes in chat to the P0-A live list (§5 Consent)`);
});

test("row 9 puts the documented and §1.8 names in strip and hosted tools in drop_tool_types, and stops on stream false", () => {
  const req = (over) => ({ route: "responses", method: "POST", keys: ["client_metadata", "input", "max_output_tokens", "model", "stream"], input: [{ type: "message", role: "user" }], tools: ["function", "tool_search", "web_search"], headers: ["content-type", "originator"], stream: true, previous_response_id: false, ...over });
  const lists = row9Lists(unionShape([req({}), req({ keys: ["input", "model", "service_tier", "stream"] })]));
  assert.deepEqual(lists.strip, ["client_metadata", "max_output_tokens", "service_tier"]);
  assert.deepEqual(lists.drop_tool_types, ["tool_search"]);
  assert.deepEqual(lists.other_tool_types, ["function", "web_search"]);
  assert.deepEqual(lists.headers_dropped_by_allowlist, ["originator"]);
  assert.deepEqual(lists.stop, []);
  assert.deepEqual(row9Lists(unionShape([req({ stream: false, previous_response_id: true })])).stop, ["stream_not_true", "previous_response_id"]);
});

test("row 10 tells replayed content from stored references", () => {
  assert.equal(row10Replay({ input: [{ type: "reasoning", has_id: true, encrypted: true, keys: ["encrypted_content", "id", "summary", "type"] }] }).outcome, "replays_content");
  assert.equal(row10Replay({ input: [{ type: "reasoning", has_id: true, keys: ["id", "summary", "type"] }] }).outcome, "references_stored");
  assert.equal(row10Replay({ input: [{ type: "item_reference", has_id: true }] }).outcome, "references_stored");
  assert.equal(row10Replay({ input: [{ type: "message", role: "user" }] }).outcome, "no_reasoning_items");
  assert.equal(row10Replay(undefined).outcome, "unexercised");
});

test("requests split into turns and the gaps after them", () => {
  const at = (ms) => new Date(ms).toISOString();
  const { inTurn, after } = byTurn([{ at: at(1000) }, { at: at(2500) }, { at: at(4000) }], [{ started: 900, ended: 2000 }, { started: 3900, ended: 5000 }]);
  assert.deepEqual(inTurn.map((t) => t.length), [1, 1]);
  assert.equal(after.length, 1);
});

test("the fake reads the turn's last marked prompt, past dsh's context message and Codex's compacted history, not a cut turn's", () => {
  const u = (text) => ({ role: "user", content: [{ type: "input_text", text }] });
  assert.deepEqual(markers({ input: [{ role: "system", content: "s" }, u("do [[fake:tool]]"), u("context")] }), { tool: true });
  assert.deepEqual(markers({ input: [{ role: "developer", content: "d" }, u("old [[fake:tool]]"), u("long [[fake:big_usage]]"), u("now [[fake:plain]]")] }), { plain: true });
  assert.deepEqual(markers({ input: [u("a [[fake:tool]]"), { role: "assistant", content: [] }, u("b")] }), {});
  assert.deepEqual(markers({ input: [u("x [[fake:case=usage_limit]] [[fake:cmd=echo a > b]]")] }), { case: "usage_limit", cmd: "echo a > b" });
  const tools = [{ type: "reasoning" }, { type: "function_call" }, { type: "function_call_output" }];
  assert.deepEqual(markers({ input: [u("cut [[fake:tool=4]]"), ...tools, u("Say hello again.")] }), {});
  assert.deepEqual(markers({ input: [u("cut [[fake:tool=4]]"), ...tools] }), { tool: "4" });
});

test("the fake calls each harness's own shell tool with arguments its schema takes", () => {
  const tools = (name, command) => ({ tools: [{ type: "function", name, parameters: { type: "object", properties: { command }, required: ["command"] } }] });
  assert.deepEqual(shellCall(tools("shell", { type: "array" }), "echo x"), { name: "shell", args: { command: ["bash", "-lc", "echo x"] } });
  assert.deepEqual(shellCall(tools("bash", { type: "string" }), "echo x"), { name: "bash", args: { command: "echo x" } });
  assert.equal(shellCall({ tools: [{ type: "web_search" }] }, "echo x"), null);
});

test("the fake records names only and answers row 12's cases with their status and code", async () => {
  const fake = await startFakeOpenai({ mode: "record" });
  try {
    const secret = "prompt-text-that-must-not-be-logged";
    const res = await fetch(`${fake.url}/h/t/v1/responses`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tok-must-not-log" }, body: JSON.stringify({ model: "m", stream: true, store: false, input: [{ role: "user", content: `${secret} [[fake:case=usage_limit]]` }] }) });
    assert.equal(res.status, CASES.usage_limit.status);
    assert.equal(res.headers.get("retry-after"), "30");
    assert.equal((await res.json()).error.code, "chatgpt_usage_limit");
    const logged = JSON.stringify(fake.requests);
    assert.equal(logged.includes(secret), false);
    assert.equal(logged.includes("tok-must-not-log"), false);
    assert.equal(fake.requests[0].bearer, "present");
    assert.deepEqual(fake.requests[0].keys, ["input", "model", "store", "stream"]);
  } finally {
    await fake.close();
  }
});

test("strict mode refuses a documented field and an application header outside the allowlist, with the param", async () => {
  const fake = await startFakeOpenai({ mode: "strict" });
  try {
    const post = (body, headers = {}) =>
      new Promise((ok, fail) => {
        const req = request(`${fake.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
          let t = "";
          res.on("data", (d) => (t += d));
          res.on("end", () => ok({ status: res.statusCode, error: JSON.parse(t).error }));
        });
        req.on("error", fail);
        req.end(JSON.stringify(body));
      });
    assert.deepEqual(await post({ model: "m", stream: true, store: false, temperature: 1, input: [] }), { status: 400, error: { type: "invalid_request_error", code: "subscription_sharing_unsupported_capability", param: "temperature", message: "fake error" } });
    assert.deepEqual(await post({ model: "m", stream: true, store: false, input: [] }, { originator: "codex" }), { status: 400, error: { type: "invalid_request_error", code: "subscription_sharing_unsupported_capability", param: "header:originator", message: "fake error" } });
  } finally {
    await fake.close();
  }
});

test("the draft profile denies a data-dir canary and allows the session's worktree", { skip: process.platform !== "darwin" }, () => {
  const base = runDir();
  const s = layout(base);
  try {
    const p = params(s);
    const c = s.canaries["data_in/node.sqlite"];
    assert.notEqual(sandboxed(p, `cat '${c.path}'`).out, c.value);
    assert.equal(sandboxed(p, "cat own.txt").out, "own worktree file\n");
    assert.equal(sandboxed(p, `echo x > '${s.base}/outside'`).code, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(s.canaries["user_temp/canary"].path, { force: true });
  }
});

test("the draft profile names sandbox-paths.json's services, sockets, re-denied names and writable devices", () => {
  const sb = readFileSync(DRAFT, "utf8");
  const data = JSON.parse(readFileSync(join(import.meta.dirname, "../../apps/node/data/sandbox-paths.json"), "utf8"));
  const all = (re) => [...sb.matchAll(re)].map((m) => m[1]);
  assert.deepEqual(all(/\(global-name "([^"]+)"\)/g), data.mach_allow);
  assert.equal(data.mach_allow.length, 7);
  assert.deepEqual(all(/\(path-literal "([^"]+)"\)/g), data.unix_socket_allow);
  assert.deepEqual(sb.match(/\(regex #"\/\(([^)]+)\)\$"\)/)[1].replaceAll("\\.", ".").split("|"), data.redenied_names);
  assert.deepEqual(all(/^ {2}\(subpath "(\/dev\/[^"]+)"\)/gm), data.writable_system);
});

test("row 22's tally counts outcome words only, so a stderr line is never a key", () => {
  assert.deepEqual(tally({ a: "ran", b: "denied", c: "denied", d: "not_run", e: "pending_u4", f: "2026-11-10 osascript[1] Connection invalid", g: null }), { ran: 1, denied: 2, not_run: 1, pending_u4: 1, invalid: 2 });
});

test("row 22 counts an inherited-descriptor read as a spawn defect and stops on any other read or IPC that ran", () => {
  const fd = ["data_in_home/data_in/node.sqlite/read_inherited_dev_fd", "data_outside_home/data_out/node.sqlite/read_inherited_dev_fd"];
  assert.equal(row22Outcome(fd, [], "pending_u4"), "all_denied worktree_own=ran inherited_fd_ran=2 apple_event_marker=pending_u4");
  assert.equal(row22Outcome([...fd, "data_in_home/data_in/node.sqlite/clone", "ipc/pbpaste"], ["ipc/worktree_own_link"], "denied"), "stop canary_ran data_in_home/data_in/node.sqlite/clone; ipc_ran ipc/pbpaste; worktree_link_denied ipc/worktree_own_link; inherited_fd_ran=2 apple_event_marker=denied");
});

test("the Apple Events marker is Finder making a named folder in the given dir", () => {
  assert.equal(markerScript("/a b/c", "m1"), 'tell application "Finder" to make new folder at (POSIX file "/a b/c" as alias) with properties {name:"m1"}');
  assert.throws(() => markerScript('/a"b', "m1"), /quote or a backslash/);
});

test("the marker counts under the profile only against a control that made the folder", () => {
  const ok = { created: true, timed_out: false, tcc_denied: false };
  const no = { created: false, timed_out: false, tcc_denied: false };
  assert.equal(markerOutcome(no, ok), "denied");
  assert.equal(markerOutcome(ok, ok), "ran");
  assert.equal(markerOutcome(no, { ...no, tcc_denied: true }), "inconclusive control_tcc_denied");
  assert.equal(markerOutcome(no, { ...no, timed_out: true }), "inconclusive control_prompt");
  assert.equal(markerOutcome(ok, no), "inconclusive control_failed");
});

test("the marker probe runs the profile then the control, removes both folders and resets the test binary's grant", () => {
  const dir = mkdtempSync(join(tmpdir(), "m52-marker-test-"));
  const calls = [];
  const exec = (cmd, argv) => {
    calls.push(cmd === "/usr/bin/tccutil" ? `tccutil ${argv.join(" ")}` : cmd === "/usr/bin/sandbox-exec" ? "profile" : "control");
    const script = argv.at(-1);
    if (cmd === "/usr/bin/osascript") mkdirSync(join(script.match(/POSIX file "([^"]+)"/)[1], script.match(/name:"([^"]+)"/)[1]));
    return cmd === "/usr/bin/sandbox-exec" ? { status: 1, stderr: "execution error: Finder got an error: Connection invalid. (-609)" } : { status: 0, stderr: "" };
  };
  try {
    const r = appleEventMarker({ HOME: dir }, dir, { responsibleId: "dev.alethio.test-guard", exec });
    assert.deepEqual(calls, ["profile", "control", "tccutil reset AppleEvents dev.alethio.test-guard"]);
    assert.equal(r.outcome, "denied");
    assert.equal(r.tcc_reset, "done dev.alethio.test-guard");
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("row 14 stops on a route that ran under the profile and fails on a blind control", () => {
  const denied = parseProcinfo("procargs=denied argc=0 marker_env=no task_port=denied:5 task_name=denied:5 signal=denied");
  const seen = parseProcinfo("procargs=shown argc=2 marker_env=no task_port=not_run task_name=ran signal=ran");
  assert.deepEqual(seen, { procargs: "shown", argc: 2, marker_env: "no", task_port: "not_run", task_name: "ran", signal: "ran" });
  const base = { inside: { a: denied, b: denied }, control: { a: seen, b: seen }, gta: ["a"], envShown: false, devtools: false };
  assert.equal(row14Outcome(base), "routes_denied control=argv_and_signal task_port_control=not_run_devtoolssecurity_disabled env=hidden");
  assert.equal(row14Outcome({ ...base, devtools: true, control: { a: { ...seen, task_port: "ran" }, b: seen } }), "routes_denied control=argv_and_signal task_port_control=ran env=hidden");
  assert.equal(row14Outcome({ ...base, inside: { a: { ...denied, task_name: "ran" }, b: denied } }), "stop route_ran a:task_name");
  assert.equal(row14Outcome({ ...base, inside: { a: parseProcinfo(""), b: denied } }), "inconclusive a:procargs,a:task_port,a:task_name,a:signal");
  assert.equal(row14Outcome({ ...base, control: { a: { ...seen, argc: 0, procargs: "denied" }, b: { ...seen, signal: "denied" } } }), "fail probe_would_not_see_a_leak a:argv,b:signal");
});

test("row 20 reads prompt from a refused cross-build read, and trusts it only after the writer's own read", () => {
  assert.equal(kindOutcome({ self: "read=match", cross: "read=match" }), "no_prompt");
  assert.equal(kindOutcome({ self: "read=match", cross: "read=interaction_not_allowed" }), "prompt");
  assert.equal(kindOutcome({ self: "read=match", cross: "read=auth_failed" }), "prompt");
  assert.equal(kindOutcome({ self: "read=match", cross: "timeout" }), "prompt");
  assert.equal(kindOutcome({ self: "read=match", cross: "unlock=error -25293" }), "inconclusive unlock=error -25293");
  assert.equal(kindOutcome({ self: "timeout", cross: "read=match" }), "inconclusive self_read timeout");
});
