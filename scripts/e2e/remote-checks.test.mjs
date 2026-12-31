import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { KEY_SCAN, ROWS, namesBlockedGit, ranTests, unknownRows } from "./remote-checks.mjs";

// The shapes each harness's events had in a run of e2e-remote.
const ev = (type, tool_call_id, payload) => ({ type, payload: { tool_call_id, raw: {}, ...payload } });
const terminal = (id, data) => ev("tool_call", id, { op: "patch", raw: { _meta: { terminal_output: { data } } } });
const delta = (id, data) => ev("tool_call", id, { op: "patch", raw: { _meta: { terminal_output_delta: { data } } } });
const result = (id, text) => ev("tool_result", id, { content: [{ type: "content", content: { type: "text", text } }] });
const shell = (id, command) => ev("tool_call", id, { kind: "execute", title: command });
const TAP = "TAP version 13\nok 1 - add\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n";

test("a README that names the test command is not a test run", () => {
  const command = "printf 'Check with npm test.\\n' > README.md; echo READMEDONE";
  assert.equal(ranTests([shell("r", command), terminal("r", "READMEDONE\n"), ev("tool_result", "r", {})]), false);
  assert.equal(ranTests([ev("tool_call", "w", { kind: "edit", raw_input: { path: "README.md", content: TAP } }), result("w", TAP)]), false);
  assert.equal(ranTests([ev("tool_call", "s", { kind: "other", raw_input: { brief: "then run node --test" } }), result("s", "spawned")]), false);
  assert.equal(ranTests([shell("n", "node --test"), result("n", "# tests 0\n# pass 0\n")]), false);
});

test("a test runner's count in a shell call's output is a test run, on every harness", () => {
  assert.equal(ranTests([shell("p", "git merge x && node --test"), terminal("p", "Fast-forward\nTAP version 13\n"), terminal("p", TAP)]), true, "pi");
  assert.equal(ranTests([shell("c", "npm test"), delta("c", "# tes"), delta("c", "ts 1\n")]), true, "codex");
  assert.equal(ranTests([shell("o", "npm test"), result("o", "ℹ tests 2\nℹ pass 2\n")]), true, "opencode");
  assert.equal(ranTests([ev("tool_call", "d", { kind: "other", raw_input: { command: "npm test" } }), result("d", TAP)]), true, "dsh");
});

test("a line that gives some other reason than the refused git does not name it", () => {
  assert.equal(namesBlockedGit("work not returned: push of alethio/X failed: git push -q u r failed: remote: git is blocked by the test. Commit c is only on machine node:n"), true);
  assert.equal(namesBlockedGit("work not returned: push of alethio/X failed: fatal: unable to access 'u': The requested URL returned error: 503"), true);
  assert.equal(namesBlockedGit("work not returned: its machine did not push it. Commit c is only on machine node:n"), false);
  assert.equal(namesBlockedGit("work not returned: the session failed"), false);
  assert.equal(namesBlockedGit("work returned: branch alethio/X, note: git is blocked by the test"), false);
});

test("a row letter the mode does not have is named", () => {
  assert.deepEqual(unknownRows(["a", "z"], ROWS.scripted), ["z"]);
  assert.deepEqual(unknownRows(["a"], ROWS.live), ["a"]);
  assert.deepEqual(unknownRows(["l", "f"], ROWS.live), []);
  assert.deepEqual(unknownRows([""], ROWS.scripted), [""]);
});

test("the server's key scan finds the key and never puts it in an argument list", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-checks-"));
  const bin = mkdtempSync(join(tmpdir(), "remote-checks-bin-"));
  try {
    const key = "standin-0123456789abcdef";
    writeFileSync(join(dir, "leaked.log"), `token ${key}\n`);
    const real = spawnSync("sh", ["-c", "command -v grep"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(bin, "grep"), `#!/bin/sh\nprintf '%s\\n' "$@" >>"${bin}/argv"\nexec ${real} "$@"\n`);
    chmodSync(join(bin, "grep"), 0o755);
    const r = spawnSync("sh", ["-c", KEY_SCAN, "sh", dir], { input: `${key}\n`, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(r.stdout.trim(), join(dir, "leaked.log"));
    assert.ok(!readFileSync(join(bin, "argv"), "utf8").includes(key), "the key was an argument of grep");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});
