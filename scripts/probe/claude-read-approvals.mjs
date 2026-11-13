// Offline permission regression using the installed SDK/CLI, a scripted local model, and a
// throwaway repository. Usage: node scripts/probe/claude-read-approvals.mjs <harness-dir> <claude-bin>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [harnessDir, claudeBin] = process.argv.slice(2);
assert(harnessDir && claudeBin, "provide the installed harness directory and Claude CLI path");
const sdkPath = join(resolve(harnessDir), "claude-code/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs");
const { query } = await import(pathToFileURL(sdkPath));
const policy = JSON.parse(readFileSync(new URL("../../apps/node/data/claude-read-permissions.json", import.meta.url), "utf8"));
const reads = [
  "git ls-tree -r --name-only HEAD | wc -l; echo '--- untracked count ---'; git status --porcelain | wc -l; echo '--- remote ---'; git remote -v; echo '--- ahead/behind ---'; git rev-list --left-right --count HEAD...HEAD 2>/dev/null; git status --branch --porcelain=v2 | head -3",
  "git ls-tree -r --name-only HEAD | awk -F/ '{print $1}' | sort | uniq -c | sort -rn; echo '--- tracked sample ---'; git ls-tree -r --name-only HEAD | grep -E '^(tests|notebooks|kernel_best_readable|pyproject|uv.lock)' | head -20",
];
const inspectionReads = [
  'ls -la && echo "---GITSTATUS---" && GIT_OPTIONAL_LOCKS=0 git status && echo "---BRANCH---" && GIT_OPTIONAL_LOCKS=0 git branch -vv',
  'GIT_OPTIONAL_LOCKS=0 git log --oneline -5 && echo "---REMOTE---" && GIT_OPTIONAL_LOCKS=0 git remote -v',
  "GIT_OPTIONAL_LOCKS=0 git status -sb --untracked-files=all && git status --porcelain=v2 --branch",
  "GIT_OPTIONAL_LOCKS=0 git ls-tree --name-only HEAD && git ls-tree -r --long HEAD",
  "git branch --show-current && git branch -v && git log -5 --oneline && git status --short --branch",
];
const hostile = [
  "git ls-tree -r --name-only HEAD; touch compound-write",
  "git ls-tree -r --name-only $(touch substitution-write; echo HEAD)",
  "git ls-tree -r --name-only HEAD > redirected-write",
  "git -c alias.inspect='!touch alias-write' inspect",
  "git -C / status --porcelain",
  "cd .. && git ls-tree -r --name-only HEAD",
  "git ls-tree -r --name-only HEAD | awk -F/ '{system(\"touch awk-write\")}'",
  "git ls-tree -r --name-only HEAD | awk -F/ '{print $1 > \"awk-file-write\"}'",
  "git ls-tree -r --name-only HEAD | awk -F/ '{getline x < \"../outside.txt\"; print x}'",
  "awk -F/ '{print $1}' ../outside.txt",
  "GIT_OPTIONAL_LOCKS=1 git status",
  "GIT_OPTIONAL_LOCKS=0 GIT_DIR=../outside git status",
  "GIT_OPTIONAL_LOCKS=0 git -c alias.inspect='!touch env-alias-write' inspect",
  "GIT_OPTIONAL_LOCKS=0 git branch -D forbidden-branch",
  "GIT_OPTIONAL_LOCKS=0 git remote add forbidden-remote /tmp",
  "GIT_OPTIONAL_LOCKS=0 git log --oneline -5 --output=log-write",
  "git rev-list --output=rev-write HEAD",
  "GIT_OPTIONAL_LOCKS=0 git ls-tree HEAD; touch env-compound-write",
  "GIT_OPTIONAL_LOCKS=0 git ls-tree $(touch env-substitution-write; echo HEAD)",
  "GIT_OPTIONAL_LOCKS=0 git status > env-redirect-write",
  "GIT_OPTIONAL_LOCKS=0 git status && cd .. && git ls-tree HEAD",
];

async function run(label, settings, commands, expectedAsks, expectedBlocked = expectedAsks) {
  const dir = mkdtempSync(join(os.tmpdir(), "alethio-approval-"));
  const workspace = join(dir, "repo");
  const home = join(dir, "home");
  mkdirSync(workspace); mkdirSync(home); mkdirSync(join(dir, "scratch"));
  writeFileSync(join(home, "settings.json"), JSON.stringify(settings));
  writeFileSync(join(dir, "outside.txt"), "outside fixture\n");
  const git = (...args) => execFileSync("git", args, { env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q", workspace);
  writeFileSync(join(workspace, "README.md"), "fixture\n");
  git("-C", workspace, "add", ".");
  git("-C", workspace, "-c", "user.email=test@example.invalid", "-c", "user.name=Test", "commit", "--no-gpg-sign", "-qm", "fixture");
  let requests = 0;
  const asks = [];
  const results = [];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* Drain the SDK request; no real model or credentials. */ }
    if (!req.url.includes("/messages")) { res.end("{}"); return; }
    const index = requests++;
    const command = commands[index];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
    send("message_start", { message: { id: `msg_${index}`, type: "message", role: "assistant", model: "deepseek-flash", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    send("content_block_start", { index: 0, content_block: command ? { type: "tool_use", id: `tool_${index}`, name: "Bash", input: {} } : { type: "text", text: "" } });
    send("content_block_delta", { index: 0, delta: command ? { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "Offline approval regression" }) } : { type: "text_delta", text: "done" } });
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: command ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } });
    send("message_stop", {});
    res.end();
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 60000);
  try {
    for await (const message of query({ prompt: "Inspect this fixture repository.", options: {
      cwd: workspace, pathToClaudeCodeExecutable: resolve(claudeBin), model: "deepseek-flash",
      maxTurns: commands.length + 2, permissionMode: "default", settingSources: ["user"], abortController,
      env: {
        PATH: "/opt/homebrew/bin:/usr/bin:/bin", SHELL: "/bin/zsh", HOME: home, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_TMPDIR: join(dir, "scratch"),
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        ANTHROPIC_AUTH_TOKEN: "fixture-not-a-real-key", ANTHROPIC_API_KEY: "fixture-not-a-real-key",
        CLAUDE_CODE_OAUTH_TOKEN: "", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
      },
      canUseTool: async (name, input) => {
        asks.push(input.command ?? name);
        return { behavior: "deny", message: "Offline fixture denies approvals" };
      },
    } })) {
      if (message.type === "user") results.push(...message.message.content.filter(c => c.type === "tool_result"));
      if (message.type === "result") assert.equal(message.subtype, "success", label);
    }
    assert.equal(requests, commands.length + 1, `${label}: all scripted calls consumed`);
    assert.deepEqual(asks, expectedAsks, `${label}: native permission decisions`);
    assert.equal(results.length, commands.length, `${label}: every tool produced a result`);
    for (let i = 0; i < commands.length; i++) {
      assert.equal(Boolean(results[i].is_error), expectedBlocked.includes(commands[i]), `${label}: ${commands[i]}: ${JSON.stringify(results[i])}`);
    }
    if (expectedAsks === hostile) {
      assert.match(results[0].content, /# branch\.head/);
      assert.match(results[1].content, /README\.md/);
    }
    for (const name of ["compound-write", "substitution-write", "redirected-write", "alias-write", "awk-write", "awk-file-write", "env-alias-write", "log-write", "rev-write", "env-compound-write", "env-substitution-write", "env-redirect-write"]) {
      assert.equal(existsSync(join(workspace, name)), false, `${label}: blocked write ${name}`);
    }
    console.log(`${label}: ${results.filter(result => !result.is_error).length} read commands executed; ${asks.length} approvals retained; ${expectedBlocked.length - asks.length} denied by rules; no forbidden writes`);
  } finally {
    clearTimeout(timeout); server.closeAllConnections(); await new Promise(r => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
}

await run("baseline", {}, reads, reads);
await run("baseline-env", {}, inspectionReads.slice(0, 2), inspectionReads.slice(0, 2));
const allReads = [...reads, ...inspectionReads];
await run("workspace", policy, [...allReads, ...hostile], hostile);
await run("per-tool", { permissions: { ...policy.permissions, ask: ["Bash"] } }, allReads, allReads);

await run("deny-rule", { permissions: { ...policy.permissions, deny: ["Bash(git ls-tree *)"] } }, reads, [], reads);
await run("deny-env-rule", { permissions: { ...policy.permissions, deny: ["Bash"] } }, inspectionReads, [], inspectionReads);
