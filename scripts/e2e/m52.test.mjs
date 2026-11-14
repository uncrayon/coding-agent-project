import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { needleForms, searchTrees } from "./canaries.mjs";
import { startFakeAnthropic } from "./fake-anthropic.mjs";
import { acceptedGaps, applicableGaps, checkGaps, gateRefusal, printGapLines } from "./m52-gap.mjs";
import { isLoopback, logViolations, outboundViolations, parseLsof } from "./m52-guards.mjs";
import { nodeCapabilities, restartNode } from "./m52-stack.mjs";

const LINE = "GATE G1=GO_GAP provisional 2026-11-11 rev=11 harnesses=codex,pi,dsh gaps=plan_calls_by_agent,grant_plaintext_same_uid,sandbox_ipc_reach:com.apple.logd pending_gaps=tool_shape_gap";
const P0 = `${LINE}\nGAP row_recorded_gap\n`;

test("the accepted set is the GATE line's gaps and pending gaps, parameterised ones included", () => {
  const a = acceptedGaps(P0);
  assert.equal(a.gate, "GO_GAP");
  assert.equal(a.provisional, true);
  assert.deepEqual([...a.ids].sort(), ["grant_plaintext_same_uid", "plan_calls_by_agent", "sandbox_ipc_reach:com.apple.logd", "tool_shape_gap"]);
  assert.deepEqual(printGapLines(a.ids), ["GAP grant_plaintext_same_uid", "GAP plan_calls_by_agent", "GAP sandbox_ipc_reach com.apple.logd", "GAP tool_shape_gap"]);
});

test("the live and app legs are refused while the line is provisional or has a pending GAP", () => {
  assert.equal(gateRefusal(acceptedGaps(P0)), "gate_provisional");
  const clean = LINE.replace(" provisional", "").replace("pending_gaps=tool_shape_gap", "pending_gaps=");
  assert.equal(gateRefusal(acceptedGaps(clean)), null);
  assert.equal(gateRefusal(acceptedGaps(clean.replace("pending_gaps=", "pending_gaps=x_y"))), "gate_provisional");
  assert.equal(gateRefusal(acceptedGaps("no gate here")), "gate_provisional");
});

test("grant_plaintext_same_uid applies only on plain storage", () => {
  const a = acceptedGaps(P0);
  assert.equal(applicableGaps(a, { storage: "plain" }).size, 4);
  assert.equal(applicableGaps(a, { storage: "wrapped" }).size, 3);
  assert.equal(applicableGaps(a, { storage: null }).has("grant_plaintext_same_uid"), false);
});

test("a run fails on a GAP outside the set, on a missing one and on an unmet condition", () => {
  const a = acceptedGaps(P0);
  const applies = applicableGaps(a, { storage: "wrapped" });
  const out = printGapLines(applies).join("\n");
  assert.equal(checkGaps({ accepted: a, applies, output: out }).ok, true);
  assert.deepEqual(checkGaps({ accepted: a, applies, output: `${out}\nGAP made_up` }).unexpected, ["made_up"]);
  assert.deepEqual(checkGaps({ accepted: a, applies, output: `${out}\nGAP sandbox_ipc_reach com.apple.diagnosticd` }).unexpected, ["sandbox_ipc_reach:com.apple.diagnosticd"]);
  assert.deepEqual(checkGaps({ accepted: a, applies, output: out.replace("GAP plan_calls_by_agent\n", "") }).missing, ["plan_calls_by_agent"]);
  assert.deepEqual(checkGaps({ accepted: a, applies, output: `${out}\nGAP grant_plaintext_same_uid` }).inapplicable, ["grant_plaintext_same_uid"]);
});

test("lsof's machine output yields the non-loopback remotes only", () => {
  const text = ["p101", "cnode", "f20", "PTCP", "n127.0.0.1:8890->127.0.0.1:50000", "TST=ESTABLISHED", "f21", "PTCP", "n192.168.0.5:50001->203.0.113.9:443", "TST=ESTABLISHED", "f22", "PTCP", "n*:8892", "TST=LISTEN", "f23", "PTCP", "n[::1]:50002->[::1]:8890", "TST=ESTABLISHED"].join("\n");
  const conns = parseLsof(text);
  assert.equal(conns.length, 4);
  assert.deepEqual(outboundViolations(conns).map((c) => c.remote), ["203.0.113.9:443"]);
  assert.equal(isLoopback("[::1]"), true);
  assert.equal(isLoopback("::ffff:127.0.0.1"), true);
  assert.equal(isLoopback("10.0.0.1"), false);
});

test("the node's outbound log names its non-loopback hosts", () => {
  const text = ['{"host":"127.0.0.1"}', "not json", '{"url":"https://api.openai.com/v1/responses"}'].join("\n");
  assert.deepEqual(logViolations(text), [{ host: "api.openai.com", path: null }]);
});

test("the byte search finds a value raw and inside any base64 alignment", () => {
  const dir = mkdtempSync(join(tmpdir(), "m52-test-"));
  try {
    const value = "0123456789abcdef0123456789abcdef";
    for (const pad of ["", "a", "ab"]) writeFileSync(join(dir, `b64-${pad.length}`), Buffer.from(`${pad}${value}zz`).toString("base64"));
    writeFileSync(join(dir, "raw"), `x ${value} y`);
    writeFileSync(join(dir, "clean"), "0123456789abcdef");
    const hits = searchTrees([dir], [{ id: "c1", value }]).map((h) => h.file.split("/").at(-1)).sort();
    assert.deepEqual(hits, ["b64-0", "b64-1", "b64-2", "raw"]);
    assert.equal(needleForms("short").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the fake Anthropic answers a marker with a Bash tool call and keeps tool output out of its log", async () => {
  const fake = await startFakeAnthropic();
  try {
    const body = { model: "m", stream: false, tools: [{ name: "Bash" }], messages: [{ role: "user", content: "[[fake:bash=ls /]]" }] };
    const first = await (await fetch(`${fake.url}/v1/messages`, { method: "POST", body: JSON.stringify(body) })).json();
    assert.deepEqual(first.content.map((b) => [b.type, b.name, b.input]), [["tool_use", "Bash", { command: "ls /" }]]);
    const again = { ...body, messages: [...body.messages, { role: "assistant", content: first.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: first.content[0].id, content: "SECRET-OUTPUT" }] }] };
    const second = await (await fetch(`${fake.url}/v1/messages`, { method: "POST", body: JSON.stringify(again) })).json();
    assert.deepEqual(second.content, [{ type: "text", text: "done after 1 tool calls" }]);
    assert.equal(JSON.stringify(fake.requests).includes("SECRET-OUTPUT"), false);
  } finally {
    await fake.close();
  }
});

test("nodeHttp sends the Host it is given, and adminRoutes reads the routes from the node's sources", async () => {
  const { createServer } = await import("node:http");
  const { mkdirSync } = await import("node:fs");
  const { adminRoutes, nodeHttp } = await import("./m52-steps.mjs");
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.host);
    res.writeHead(req.headers.host === "evil.example" ? 403 : 401).end();
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const ctx = { stack: { port: server.address().port - 4 } };
  try {
    assert.equal((await nodeHttp(ctx, "/admin/logins/status")).status, 401);
    assert.equal((await nodeHttp(ctx, "/admin/logins/status", { host: "evil.example" })).status, 403);
    assert.deepEqual(seen, [`127.0.0.1:${server.address().port}`, "evil.example"]);
  } finally {
    server.close();
  }
  const dir = mkdtempSync(join(tmpdir(), "m52-routes-"));
  try {
    mkdirSync(join(dir, "apps/node/src"), { recursive: true });
    writeFileSync(join(dir, "apps/node/src/local_http.rs"), 'm.get("/admin/logins/status"); m.post("/admin/logins/chatgpt/sign-in"); m.get("/openai/v1/models");');
    assert.deepEqual(adminRoutes(dir), ["/admin/logins/chatgpt/sign-in", "/admin/logins/status"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restart waits for the current process's welcome despite persisted capabilities", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m52-restart-"));
  const dirs = Object.fromEntries(["cp", "data", "logs", "envcap"].map((name) => [name, join(dir, name)]));
  for (const path of Object.values(dirs)) mkdirSync(path, { recursive: true });
  const cpDir = join(dirs.cp, "control-plane-NodeDO");
  mkdirSync(cpDir);
  const db = new DatabaseSync(join(cpDir, "node.sqlite"));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  db.prepare("INSERT INTO meta VALUES ('capabilities', ?)").run(JSON.stringify({ harnesses: ["codex"] }));
  db.close();
  assert.deepEqual(nodeCapabilities(dirs.cp), { harnesses: ["codex"] });

  const reservation = createServer();
  await new Promise((ok) => reservation.listen(0, "127.0.0.1", ok));
  const port = reservation.address().port;
  await new Promise((ok) => reservation.close(ok));
  const nodeBin = join(dir, "node.mjs");
  writeFileSync(nodeBin, `#!${process.execPath}
import { createServer } from "node:http";
let ready = false;
createServer((req, res) => {
  if (req.url === "/ready" && req.method === "POST") {
    ready = true;
    console.error("connector: welcomed");
  }
  res.writeHead(req.url === "/admin/logins/status" && !ready ? 503 : 200).end();
}).listen(Number(process.argv[process.argv.indexOf("--local-port") + 1]), "127.0.0.1");
`, { mode: 0o755 });
  const stack = {
    dirs, nodeBin, port: port - 4, env: {}, profilePath: join(dir, "profile.json"), planPath: join(dir, "plan.json"),
    node: { proc: { exitCode: 0 }, lines: [{ line: "connector: welcomed" }] },
  };
  const url = `http://127.0.0.1:${port}`;
  const restarting = restartNode(stack);
  restarting.catch(() => {});
  try {
    const deadline = Date.now() + 5000;
    while (await fetch(`${url}/openai/v1/models`).then(() => false, () => true)) {
      assert.ok(Date.now() < deadline, "the fixture node never bound HTTP");
      await sleep(25);
    }
    assert.equal((await fetch(`${url}/admin/logins/status`)).status, 503);
    const state = await Promise.race([restarting.then(() => "returned"), sleep(2500).then(() => "waiting")]);
    assert.equal(state, "waiting", "restart returned before the current process's connector welcome");
    await fetch(`${url}/ready`, { method: "POST" });
    const node = await restarting;
    assert.deepEqual(node.lines.map(({ line }) => line), ["connector: welcomed"]);
    assert.equal((await fetch(`${url}/admin/logins/status`)).status, 200);
  } finally {
    await fetch(`${url}/ready`, { method: "POST" }).catch(() => {});
    await Promise.race([restarting.catch(() => {}), sleep(1000)]);
    stack.node.proc.kill("SIGKILL");
    await stack.node.exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
