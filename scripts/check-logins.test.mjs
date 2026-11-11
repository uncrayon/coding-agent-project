import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dirname, "check-logins.mjs");
const REPO = join(import.meta.dirname, "..");

function sandboxRepo(files) {
  const root = mkdtempSync(join(tmpdir(), "check-logins-"));
  mkdirSync(join(root, "scripts"));
  copyFileSync(SCRIPT, join(root, "scripts/check-logins.mjs"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  return root;
}

const CRED = { "apps/node/data/credential-paths.json": '{"paths":["~/.ssh"]}' };

const run =(root, ...args) => {
  const r = spawnSync("node", [join(root, "scripts/check-logins.mjs"), ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout.trim().split("\n") };
};

test("the self-test passes", () => {
  assert.deepEqual(run(REPO, "--self-test"), { code: 0, out: ["OK check-logins self-test"] });
});

test("the lint passes on a clean tree and counts the files it scanned", () => {
  const root = sandboxRepo({
    "apps/node/src/a.rs": "fn a() {}",
    "apps/web/src/b.ts": "export const x = 'hi';",
    "apps/node/data/chatgpt-plan.json": '{"registration_client_id":"dynamic_agent_client"}',
    "apps/node/tests/t.rs": "backend-api",
    ...CRED,
  });
  assert.deepEqual(run(root), { code: 0, out: ["OK logins: 2 files, credential names only in apps/node/data/*.json"] });
});

test("the lint fails with file and line on a credential name outside the data files", () => {
  const root = sandboxRepo({ "apps/node/src/a.rs": 'fn a() {}\nconst S: &str = "Codex Auth";\n', ...CRED });
  assert.deepEqual(run(root), { code: 1, out: ['FAIL logins: apps/node/src/a.rs:2: credential name or path "Codex Auth" outside apps/node/data'] });
});

test("the naming rule fails on ChatGPT in a web string", () => {
  const root = sandboxRepo({ "apps/web/src/b.tsx": 'export const t = <b>{"Use ChatGPT"}</b>;', ...CRED });
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out[0], /^FAIL logins: apps\/web\/src\/b\.tsx:1: a string names ChatGPT/);
});

test("--gates on the repo passes on its provisional line and prints the fields", () => {
  const r = run(REPO, "--gates");
  assert.equal(r.code, 0);
  assert.match(r.out[0], /^OK gates: G1 data keys present and in their sets, recorded GAPs listed provisional=yes pending_gaps=0 provisional_keys=\d+$/);
});

test("--gates --final fails while the line is provisional", () => {
  const r = run(REPO, "--gates", "--final");
  assert.equal(r.code, 1);
  assert.ok(r.out.includes("FAIL gates: GATE line is provisional"));
});

test("--gates fails on a printed GAP that is not on the line", () => {
  const root = sandboxRepo({});
  cpSync(join(REPO, "docs"), join(root, "docs"), { recursive: true });
  cpSync(join(REPO, "apps/node/data"), join(root, "apps/node/data"), { recursive: true });
  cpSync(join(REPO, "packages/protocol/data"), join(root, "packages/protocol/data"), { recursive: true });
  const printed = join(root, "printed.txt");
  writeFileSync(printed, "GAP sandbox_ipc_reach com.apple.trustd.agent\n");
  assert.deepEqual(run(root, "--gates", "--printed-gaps", printed), {
    code: 1,
    out: ["FAIL gates: printed GAP sandbox_ipc_reach:com.apple.trustd.agent is not on the GATE line"],
  });
});
