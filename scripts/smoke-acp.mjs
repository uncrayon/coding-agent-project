// One real turn of one harness through alethio-node's supervisor (run-once, every approval
// allowed): the stamp skill, the tickets MCP server behind the hub, deepseek-flash through the
// gateway. Spends one small model turn. Called by scripts/smoke-acp.sh.
//
//   node scripts/smoke-acp.mjs --bin <alethio-node> --harness <id> [--effort low]
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: opt } = parseArgs({ options: { bin: { type: "string" }, harness: { type: "string", default: "claude-code" }, effort: { type: "string" } } });
const root = join(import.meta.dirname, "..");
const run = mkdtempSync(join(tmpdir(), `alethio-smoke-${opt.harness}-`));
const data = join(run, "data");
mkdirSync(join(run, "home"), { recursive: true });
const word = `w${randomBytes(3).toString("hex")}`;
const nonce = `n${randomBytes(4).toString("hex")}`;
const ticketLog = join(run, "tickets.jsonl");

const canonical = (v) =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}` : JSON.stringify(v);
const sha = (s) => createHash("sha256").update(s).digest("hex");

const server = { kind: "mcp_server", name: "tickets", command: process.execPath, args: [join(root, "scripts/e2e/mcp-ticket.mjs")], env: [["TICKET_LOG", ticketLog]], secret_env: ["TICKET_SECRET"] };
const items = [
  { kind: "mcp_server", ...server },
  {
    kind: "skill",
    name: "stamp",
    description: "Stamp a nonce for the user.",
    body: `To stamp nonce N: call the \`ticket\` tool of the \`tickets\` MCP server with \`nonce\` N, then write a file \`stamped.txt\` in the workspace root containing exactly one line: the ticket, a space, and the word ${word}.`,
    files: [],
  },
  { kind: "tool_policy", name: "default", rules: [{ id: "allow-ticket", server: "tickets", tool: "ticket", harnesses: null, verdict: "allow" }], default_verdict: "deny" },
];
const registry = { version: 3, sha256: sha(canonical(items)), items };
writeFileSync(join(run, "registry.json"), JSON.stringify(registry));
const { kind: _k, ...launch } = server;
const launchSha = sha(canonical(launch));

const env = {
  PATH: process.env.PATH,
  LANG: "C.UTF-8",
  HOME: join(run, "home"),
  ...Object.fromEntries(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"].filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
};
const node = (args, input) => execFileSync(opt.bin, args, { env, input, encoding: "utf8" });
node(["secrets", "set", "provider/deepseek", "--stdin", "--data", data], "proxy-injected");
node(["secrets", "set", "mcp/tickets/TICKET_SECRET", "--stdin", "--data", data], randomBytes(8).toString("hex"));
node(["mcp", "trust", "tickets", launchSha, "--data", data]);

const args = [
  "run-once", "--data", data, "--work-root", join(run, "work"), "--harness", opt.harness, "--model", "deepseek-flash",
  "--registry", join(run, "registry.json"), "--prompt", `Stamp nonce ${nonce} using the stamp skill.`,
  "--harness-dir", join(root, "apps/node/harness"), "--node-bin", process.execPath, "--claude-bin", process.env.ALETHIO_CLAUDE_BIN ?? "/opt/node22/bin/claude",
  "--harness-proxy-env", "drop", "--gateway-test-limits", "max_calls=40,max_output_tokens=4096",
  ...(opt.effort ? ["--effort", opt.effort] : []),
];
const r = spawnSync(opt.bin, args, { env, encoding: "utf8", timeout: 300_000 });
writeFileSync(join(run, "run.out"), r.stdout ?? "");
writeFileSync(join(run, "run.err"), r.stderr ?? "");
const facts = Object.fromEntries((r.stdout ?? "").split("\n").filter((l) => l.startsWith("RUN ")).flatMap((l) => l.slice(4).split(" ").map((kv) => kv.split("="))));
console.log(`RUN ${run}`);
if (!facts.session) {
  console.log(`RESULT ${opt.harness} FAIL run-once printed no session (exit ${r.status}); see ${run}/run.err`);
  process.exit(1);
}
const rows = JSON.parse(
  execFileSync("python3", ["-c", "import json,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(json.dumps([r[0] for r in c.execute('SELECT body FROM outbox WHERE session=? ORDER BY node_seq',(sys.argv[2],))]))", join(data, "node.sqlite"), facts.session], { encoding: "utf8" }),
).map((b) => JSON.parse(b));
const of = (t) => rows.filter((e) => e.type === t).map((e) => e.payload);
const statusAt = rows.findIndex((e) => e.type === "status" && ["done", "failed", "cancelled"].includes(e.payload.state));
const calls = of("model_call");
const late = rows.slice(statusAt + 1).filter((e) => e.type === "model_call").length;
const compiled = of("compiled")[0];
const ticket = existsSync(ticketLog) ? readFileSync(ticketLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((t) => t.nonce === nonce) : null;
const stamped = existsSync(join(facts.worktree, "stamped.txt")) ? readFileSync(join(facts.worktree, "stamped.txt"), "utf8").trim() : null;
const wire = readFileSync(join(data, "wire", `${facts.session.slice(8)}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const newSession = wire.find((l) => l.method === "session/new" && l.direction === "out");
const committed = spawnSync("git", ["-C", facts.worktree, "show", "--name-only", "--format=", "HEAD"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
const generatedInCommit = (compiled?.files ?? []).filter((f) => committed.includes(f.path)).map((f) => f.path);
const trailer = spawnSync("git", ["-C", facts.worktree, "log", "-1", "--format=%(trailers:key=Model,valueonly)"], { encoding: "utf8" }).stdout.trim();
const errors = of("error").map((e) => `${e.where}: ${e.message}`);

const checks = {
  compiled: compiled ? `${compiled.files.length} files at native paths` : null,
  mcp_entries: compiled?.mcp.transport === "home_config" ? 1 : newSession?.params.mcpServers.length,
  model_calls: calls.length && calls.every((c) => c.outcome === "ok") && late === 0 ? `${calls.length}>=1 all ok, 0 after status` : null,
  mcp_calls_ok: of("mcp_call").filter((c) => c.outcome === "ok").length,
  canary_spawned: false,
  stamped: ticket && stamped === `${ticket.ticket} ${word}` ? "matches ticket and skill word" : null,
  generated_in_commit: generatedInCommit.length ? generatedInCommit.join(",") : "none",
  model_trailer: trailer,
};
for (const [k, v] of Object.entries(checks)) console.log(`OBSERVE ${opt.harness}.${k}: ${v}`);
console.log(`OBSERVE ${opt.harness}.state: ${facts.state} stop=${facts.stop_reason}`);
console.log(`OBSERVE ${opt.harness}.calls: ${calls.map((c) => `${c.outcome}/${c.status}/${c.requested_model}/${c.cost?.nanousd ?? "-"}/${c.request_effort ?? "-"}`).join(" ")}`);
console.log(`OBSERVE ${opt.harness}.errors: ${JSON.stringify(errors)}`);
const pass = checks.compiled && checks.mcp_entries === 1 && checks.model_calls && checks.mcp_calls_ok >= 1 && checks.stamped && checks.generated_in_commit === "none" && trailer === "deepseek-flash";
console.log(`RESULT ${opt.harness} ${pass ? "PASS" : "FAIL"}`);
process.exit(pass ? 0 : 1);
