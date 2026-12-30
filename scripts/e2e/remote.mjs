// Remote machines, step 1 (docs/REMOTE-MACHINES-PLAN.md) on two real machines: the "laptop" is this
// host (workerd control plane, home node) and the "server" is a node in its own container with its
// own disk, on a Docker network. Release node binaries, real harness processes, stock git. Run it
// through scripts/e2e-remote.sh, which builds and passes the run dir.
//
//   node scripts/e2e/remote.mjs --run <dir> [--only a,b,c,d,e,f,g] [--keep] [--log] [--live [--stand-in]]
//
// a  each parent harness spawns a child on the server, the child commits, the parent merges it.
// b  uncommitted work comes back; a child that changed nothing says so.
// c  two children finish at different times while the parent is idle; it reads both.
// d  git blocked, link up: the parent reads why the work was not returned.
// e  the server's token reaches no other repo, session, import or trunk.
// f  Remove machine clicked in the web page while a child works there; the machine joins again.
// g  a task started from the New task screen at desktop width may use the server.
//
// --live replaces the scripted rows with two tasks in a person's words on DeepSeek, then f.
// Prints OBSERVE lines and ends with `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>`.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { shellCall } from "./fake-openai.mjs";
import { git, root, sleep } from "./lib.mjs";
import { eventsOf, summaryOf, ulidOf } from "./m52-observe.mjs";
import { api, claimDevice, portsFree, restartNode, startStack } from "./m52-stack.mjs";
import { KEY_SCAN, ROWS, namesBlockedGit, ranTests, unknownRows } from "./remote-checks.mjs";

const { values: opt } = parseArgs({ options: { run: { type: "string" }, only: { type: "string" }, keep: { type: "boolean", default: false }, log: { type: "boolean", default: false }, live: { type: "boolean", default: false }, "stand-in": { type: "boolean", default: false }, preflight: { type: "boolean", default: false } } });
const LIVE = opt.live;
const STAND_IN = opt["stand-in"];
const MODE_ROWS = LIVE ? ROWS.live : ROWS.scripted;
const ONLY = new Set(opt.only?.split(",") ?? MODE_ROWS);
const unknown = unknownRows([...ONLY], MODE_ROWS);
if (unknown.length) {
  console.log(`VERDICT: FAIL no row "${unknown.join('", "')}" ${LIVE ? "with" : "without"} --live (rows ${MODE_ROWS.join(",")})`);
  process.exit(1);
}

// ---------- the key (--live) ----------

/** DEEPSEEK_API_KEY from the environment, else a .env at this checkout's root or the main checkout's. */
function findKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  for (const file of envFiles()) {
    if (!existsSync(file)) continue;
    const m = readFileSync(file, "utf8").match(/^\s*(?:export\s+)?DEEPSEEK_API_KEY\s*=\s*["']?([^"'\s#]+)/m);
    if (m) return m[1];
  }
  return null;
}
function envFiles() {
  const common = spawnSync("git", ["-C", root, "rev-parse", "--git-common-dir"], { encoding: "utf8" }).stdout.trim();
  return [...new Set([join(root, ".env"), join(dirname(resolve(root, common)), ".env")])];
}
const KEY = !LIVE ? null : STAND_IN ? `standin-${randomBytes(16).toString("hex")}` : findKey();
delete process.env.DEEPSEEK_API_KEY;
if (LIVE && !KEY) {
  console.log(`VERDICT: INCONCLUSIVE --live needs DEEPSEEK_API_KEY in the environment or in ${envFiles().join(" or ")}`);
  process.exit(2);
}
if (opt.preflight) process.exit(0);
/** The model is the scripted one unless this is --live with a real key. */
const SCRIPTED = !LIVE || STAND_IN;

// ---------- run state ----------

const RUN = opt.run;
const PORT = Number(process.env.E2E_REMOTE_PORT ?? 8930);
const NODE_BIN = join(root, "target/release/alethio-node");
const SERVER_BIN = join(root, "target/bookworm/release/alethio-node");
const HARNESS_TREES = join(root, ".probe/remote/deploy");
const SERVER_HARNESSES = ["codex", "dsh", "opencode", "pi"];
const IMAGE = JSON.parse(readFileSync(join(root, "scripts/e2e/images.json"), "utf8")).images.find((i) => i.id === "node").ref;
const ID = randomBytes(4).toString("hex");
const NET = `alethio-e2e-remote-${ID}`;
const BOX = `alethio-e2e-remote-server-${ID}`;
const HOSTNAME = `remote-server-${ID}`;
const LABEL = `alethio.e2e-remote=${root}`;
const MODEL = "deepseek-flash";
const TERMINAL = new Set(["done", "failed", "cancelled"]);
const REFUSED_TOKEN = "the control plane refused this machine's token (it was probably removed)";
const WORK_SETTLED = /work returned: branch|no work returned|work not returned(?: yet)?: (?!its machine has not confirmed|the session is still closing)/;
const GIVEN = /git fetch origin alethio\/[0-9A-Z]{26} && git merge [0-9a-f]{40}/;

const observe = (k, v) => console.log(`OBSERVE ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
const failures = [];
let checks = 0;
function expect(what, ok, detail = "") {
  checks++;
  const d = typeof detail === "string" ? detail : JSON.stringify(detail);
  observe(what, ok ? "ok" : `FAIL ${d}`.trim().slice(0, 900));
  if (!ok) failures.push(`${what}${d ? `: ${d.replace(/\s+/g, " ").slice(0, 200)}` : ""}`);
  return ok;
}
async function until(what, ms, f, every = 500) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
    await sleep(every);
  }
}

let stack;
let cookie;
let ctx;
let laptop;
let gateway;
let browser;
let server;
/** The server's container exists, so there is a disk to search. */
let boxed = false;
const servers = [];

// ---------- the server machine ----------

/** Async: the gateway the server talks to runs in this process. */
function run(cmd, args, input = "") {
  return new Promise((done) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], timeout: 120_000 });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.stdin.on("error", () => {});
    p.stdin.end(input);
    p.on("close", (status) => done({ status, stdout, stderr }));
  });
}
async function docker(args, input = "") {
  const r = await run("docker", args, input);
  if (r.status !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")} exited ${r.status}: ${r.stderr.trim().slice(-300)}`);
  return r.stdout.trim();
}
/** Runs `script` in the server with `args` as $1…; never throws. `input` is its stdin. */
async function inServer(script, args = [], input = "") {
  const r = await run("docker", ["exec", "-i", BOX, "sh", "-c", script, "sh", ...args], input);
  return { status: r.status, out: `${r.stdout}${r.stderr}`.trim() };
}
/** Command lines of the server's processes that are a harness or a harness's shell. */
const harnessProcesses = async () =>
  (await inServer(`for p in /proc/[0-9]*; do [ "\${p#/proc/}" = "$$" ] && continue; tr '\\0' ' ' 2>/dev/null <$p/cmdline; echo; done`)).out.split("\n").filter((l) => /\/opt\/alethio\/harness|^sleep 6\d\d|opencode|codex/.test(l));

/** Where each machine reaches the scripted model; empty with a real key. */
const proxyEnv = () => (SCRIPTED ? { HTTPS_PROXY: gateway.proxy, SSL_CERT_FILE: gateway.ca } : {});
const serveArgs = () => ["--harness-proxy-env", "drop", ...(LIVE ? ["--gateway-test-limits", "max_calls=80,max_output_tokens=8192"] : [])];

const nodesNow = async () => (await api(stack, cookie, "/api/nodes")).body;

/** Enrolls the server with a pairing code, as a person would, then serves until something stops it. */
async function joinServer(label) {
  const minted = await api(stack, cookie, "/api/pair/codes", { kind: "node" });
  const enrolled = await docker(["exec", "-i", BOX, "alethio-node", "enroll", "--cp", gateway.cp, "--data", "/home/node/data", "--work-root", "/home/node/work", "--code-stdin", "--name", "server", "--harness-dir", "/opt/alethio/harness", "--node-bin", "/usr/local/bin/node", "--claude-bin", "none"], `${minted.body.code}\n`);
  observe(`${label}.enroll`, enrolled);
  if (KEY || SCRIPTED) await docker(["exec", "-i", BOX, "alethio-node", "secrets", "set", "provider/deepseek", "--stdin", "--data", "/home/node/data"], `${KEY ?? `fake-key-${randomBytes(12).toString("hex")}`}\n`);
  const env = Object.entries(SCRIPTED ? { HTTPS_PROXY: gateway.proxy, SSL_CERT_FILE: "/ca.pem" } : {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const proc = spawn("docker", ["exec", ...env, BOX, "alethio-node", "serve", "--data", "/home/node/data", ...serveArgs()], { stdio: ["ignore", "ignore", "pipe"] });
  const lines = [];
  createInterface({ input: proc.stderr }).on("line", (l) => (lines.push(l), writeFileSync(join(RUN, "logs/server.log"), `${l}\n`, { flag: "a" }), opt.log && process.stderr.write(`[server] ${l}\n`)));
  const serving = { proc, lines, code: null };
  proc.on("exit", (c) => (serving.code = c ?? -1));
  servers.push(serving);
  const node = await until("the server online", 90_000, async () => {
    if (serving.code !== null) throw new Error(`serve on the server exited ${serving.code}: ${lines.slice(-4).join(" | ")}`);
    return (await nodesNow()).find((n) => n.name === "server" && n.online && n.capabilities?.harnesses?.some((h) => h.id === "pi" && h.state === "ready"));
  });
  await until("the server's harness probes", 90_000, async () => (await nodesNow()).find((n) => n.node === node.node).capabilities.harnesses.filter((h) => SERVER_HARNESSES.includes(h.id)).every((h) => h.state === "ready")).catch(() => {});
  const now = (await nodesNow()).find((n) => n.node === node.node);
  observe(`${label}.server`, `${now.node} ${now.capabilities.os}, harnesses ${now.capabilities.harnesses.map((h) => `${h.id}:${h.state}`).join(" ")}`);
  server = { node: now.node, ...serving, serving };
  return server;
}

// ---------- the network between them: the control plane's door and the model's ----------

function makeCa(dir) {
  mkdirSync(dir, { recursive: true });
  const ssl = (...a) => execFileSync("openssl", a, { cwd: dir, stdio: "pipe" });
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  ssl("req", "-x509", ...ec, "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=alethio e2e CA", "-addext", "keyUsage=critical,keyCertSign");
  ssl("req", ...ec, "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=api.deepseek.com");
  writeFileSync(join(dir, "leaf.ext"), "subjectAltName=DNS:api.deepseek.com\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
  ssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "leaf.ext");
}

const listen = (s, port, host) => new Promise((ok, no) => s.once("error", no).listen(port, host, () => ok(s)));

/** The server's way to the control plane (`blockGit` refuses its git and leaves its link), and, when the model is scripted, the HTTPS proxy whose api.deepseek.com is the fakes. */
async function startGateway(ip) {
  const state = { cp: `http://${ip}:${PORT + 6}`, proxy: `http://${ip}:${PORT + 5}`, ca: join(RUN, "ca/ca.pem"), blockGit: false, blocked: 0, refused: new Set(), servers: [] };
  const upstream = (req) => ({ host: "127.0.0.1", port: PORT, method: req.method, path: req.url, headers: req.headers });
  const forward = createServer((req, res) => {
    if (state.blockGit && req.url.startsWith("/git/")) {
      state.blocked++;
      res.writeHead(503, { "content-type": "text/plain", connection: "close" });
      return res.end("git is blocked by the test\n");
    }
    const up = httpRequest(upstream(req), (r) => (res.writeHead(r.statusCode, r.headers), r.pipe(res)));
    up.on("error", () => res.destroy());
    req.pipe(up);
  });
  forward.on("upgrade", (req, sock, head) => {
    const up = connect(PORT, "127.0.0.1", () => {
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${req.rawHeaders.reduce((s, v, i) => s + (i % 2 ? `${v}\r\n` : `${v}: `), "")}\r\n`);
      up.write(head);
      sock.pipe(up).pipe(sock);
    });
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
  });
  state.servers.push(await listen(forward, PORT + 6, ip));
  if (!SCRIPTED) return state;
  makeCa(join(RUN, "ca"));
  const model = createHttpsServer({ key: readFileSync(join(RUN, "ca/leaf.key")), cert: readFileSync(join(RUN, "ca/leaf.pem")) }, (req, res) => {
    const anthropic = req.url.startsWith("/anthropic/");
    const path = anthropic ? `/deepseek${req.url.slice("/anthropic".length)}` : `/deepseek/v1${req.url.replace(/^\/v1(?=\/)/, "")}`;
    writeFileSync(join(RUN, "logs/model-routes.log"), `${req.method} ${req.url}\n`, { flag: "a" });
    const up = httpRequest({ host: "127.0.0.1", port: anthropic ? PORT + 1 : PORT + 2, method: req.method, path, headers: req.headers }, (r) => (res.writeHead(r.statusCode, r.headers), r.pipe(res)));
    up.on("error", () => res.destroy());
    req.pipe(up);
  });
  await listen(model, 0, "127.0.0.1");
  const proxy = createServer((_req, res) => (res.writeHead(403), res.end()));
  proxy.on("connect", (req, sock, head) => {
    sock.on("error", () => {});
    if (req.url !== "api.deepseek.com:443") {
      state.refused.add(req.url);
      return sock.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    const up = connect(model.address().port, "127.0.0.1", () => {
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      up.write(head);
      sock.pipe(up).pipe(sock);
    });
    up.on("error", () => sock.destroy());
  });
  state.servers.push(model, await listen(proxy, PORT + 5, ip));
  return state;
}

// ---------- the scripted model ----------

/** `[parent]` and `[kid]` plans of the running scenarios, found by a marker in the request. */
const plans = [];
const flat = (l) => (typeof l === "string" ? l : Array.isArray(l) ? l.map((c) => c?.text ?? "").join("\n") : JSON.stringify(l ?? ""));
const toolOutputs = (body) =>
  body.messages
    ? body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c?.type === "tool_result").map((c) => flat(c.content))
    : (Array.isArray(body.input) ? body.input : []).filter((i) => /_output$/.test(i?.type ?? "")).map((i) => flat(i.output));
function toolNamed(body, re) {
  for (const t of body.tools ?? []) {
    if (t?.type === "namespace") {
      const k = (t.tools ?? []).find((x) => re.test(x?.name ?? ""));
      if (k) return { name: k.name, namespace: t.name };
    } else if (re.test(t?.name ?? "")) return { name: t.name };
  }
  throw new Error(`no tool ${re} among ${(body.tools ?? []).map((t) => t.name ?? t.type)}`);
}
function asReply(body, action) {
  if (action.text !== undefined) return { kind: "text", text: action.text };
  let c;
  if (action.tool) c = { ...toolNamed(body, new RegExp(`agents__${action.tool}$`)), args: action.args, input: action.args };
  else if (body.messages) {
    const args = { command: action.sh, description: "step" };
    c = { ...toolNamed(body, /^bash$/i), args, input: args };
  } else {
    c = shellCall(body, action.sh);
    if (!c) throw new Error("no shell tool");
    // Codex's workspace-write sandbox has no network: a command that needs the loopback git endpoint asks to run outside it.
    const props = (body.tools ?? []).find((t) => t.name === c.name)?.parameters?.properties ?? {};
    if (action.outside && props.sandbox_permissions) Object.assign(c.args, { sandbox_permissions: "require_escalated", justification: "Get the helper's commit from the loopback git endpoint." });
  }
  return body.messages ? { kind: "tool", calls: [c] } : { kind: "tool", call: c };
}
function scripted(body) {
  if (!(body.tools ?? []).length) return { kind: "text", text: "title" };
  const text = JSON.stringify(body.messages ?? body.input ?? "");
  const plan = plans.find((p) => p.role === "parent" && p.marker.test(text)) ?? plans.find((p) => p.role === "kid" && p.marker.test(text));
  if (!plan) return { kind: "text", text: "ok" };
  plan.requests.push(text);
  plan.outs = toolOutputs(body);
  try {
    return asReply(body, plan.next(plan.outs, plan));
  } catch (e) {
    plan.error = e.message.slice(0, 300);
    console.log(`SCRIPT ${plan.marker}: ${plan.error}`);
    return { kind: "text", text: "script error" };
  }
}
function plan(role, marker, next) {
  const p = { role, marker, next, outs: [], requests: [], error: null };
  plans.push(p);
  return p;
}

const commitAll = (message) => `git add -A && git -c user.name=kid -c user.email=kid@example.invalid commit -qm '${message}'`;
const KID = {
  committed: `echo "host=$(hostname)" > kid.txt && ${commitAll("kid work")}; echo "status=[$(git status --porcelain)]"; git log --oneline -1`,
  uncommitted: `echo "host=$(hostname)" > kid.txt; git status --porcelain`,
  unchanged: `git status --porcelain; echo looked`,
};

/** A child's plan: one shell command, then done. `onStart` runs before its first answer. */
function kidPlan(tag, name, cmd, onStart = () => {}) {
  const goal = `E2E-K-${tag}-${name} do the step you are given`;
  const p = plan("kid", new RegExp(`E2E-K-${tag}-${name} `), (outs) => {
    if (outs.length) return { text: "KIDDONE" };
    onStart();
    return { sh: cmd };
  });
  return { ...p, name, goal, plan: p };
}
const spawnCall = (kid) => ({ tool: "spawn", args: { name: kid.name, harness: "pi", model: MODEL, node: "server", workspace: "fork", brief: { goal: kid.goal, acceptance: [{ id: "c1", text: "the step ran" }], report: "one line", roster: [] } } });

/**
 * A parent's plan: run `first`, spawn `kids`, then either end its turn (`then: "idle"`) or hold in
 * agents__wait until each child's work is settled and run the command it was given.
 */
function parentPlan(tag, kids, { first = null, then = "merge", outside = false } = {}) {
  return plan("parent", new RegExp(`E2E-P-${tag} `), (outs) => {
    if (outs.length > 40) return { text: "gave up" };
    if (first && !outs.some((o) => o.includes("FIRSTDONE"))) return { sh: `${first}; echo FIRSTDONE` };
    const spawned = outs.filter((o) => /spawned \S+ \(/.test(o)).length;
    if (spawned < kids.length) return outs.length > kids.length + 3 ? { text: "spawn refused" } : spawnCall(kids[spawned]);
    if (then === "idle") return { text: "waiting for them" };
    const settled = outs.find((o) => WORK_SETTLED.test(o));
    if (!settled) return { tool: "wait", args: { agents: kids.map((k) => k.name), timeout_ms: 20_000 } };
    const command = settled.match(GIVEN)?.[0];
    if (!command || then !== "merge") return { text: "read the report" };
    // A parent with files of its own does as the line says before it runs the command.
    const own = first && settled.includes("Commit your own uncommitted files first") ? "git add -A && git commit -qm 'my own files' && " : "";
    if (!outs.some((o) => o.includes("MERGEDONE"))) return { sh: `{ ${own}${command}; } 2>&1; echo "EXIT=$?"; echo MERGEDONE`, outside };
    return { text: "merged" };
  });
}

// ---------- sessions ----------

const rid = () => `e2e-${randomBytes(8).toString("hex")}`;
async function createSession(prompt, harness, { limits } = {}) {
  const r = await api(stack, cookie, "/api/sessions", { client_request_id: rid(), prompt, node: laptop, harness, model: MODEL, effort: null, repo: { provider: "remote", repo: "demo", base: "refs/heads/main" }, approval_floor: "none", on_offline: null, move_after_ms: null, nodes: [laptop, server.node], ...(limits ? { limits } : {}) });
  if (r.status !== 200) throw new Error(`create answered ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.session;
}
const sessionsNow = async () => (await api(stack, cookie, "/api/sessions")).body;
const childrenOf = async (rootSession) => (await sessionsNow()).filter((s) => s.tree?.root === rootSession && s.session !== rootSession);
/** Allows every waiting approval of `session`, as the person would. */
async function allowApprovals(session, allowed) {
  const events = await eventsOf(ctx, session);
  const decided = new Set(events.filter((e) => e.type === "approval").map((e) => e.payload.request_id));
  for (const e of events.filter((x) => x.type === "approval_request" && !decided.has(x.payload.request_id) && !allowed.has(x.payload.request_id))) {
    const option = e.payload.options.find((o) => /^allow/.test(o.kind)) ?? e.payload.options[0];
    const r = await api(stack, cookie, `/api/sessions/${ulidOf(session)}/approvals`, { request_id: e.payload.request_id, option_id: option.option_id });
    if (r.status === 200) allowed.add(e.payload.request_id);
  }
}
async function ended(session, ms, allowed = null) {
  return until(`${session} to end`, ms, async () => {
    if (allowed) await allowApprovals(session, allowed);
    const s = await summaryOf(ctx, session);
    return s && TERMINAL.has(s.state) ? s : null;
  });
}
function laptopSession(session) {
  const db = new DatabaseSync(join(stack.dirs.data, "node.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT * FROM sessions WHERE session = ?").get(session);
  } finally {
    db.close();
  }
}
const inParent = (session, file) => {
  const f = join(laptopSession(session).worktree, file);
  return existsSync(f) ? readFileSync(f, "utf8") : null;
};
const userClone = () => {
  const dir = join(RUN, "clones", rid());
  execFileSync(NODE_BIN, ["repo", "clone", "demo", dir, "--data", stack.dirs.data], { env: { PATH: process.env.PATH }, stdio: "pipe" });
  return dir;
};
const errorsOf = async (session) => (await eventsOf(ctx, session)).filter((e) => e.type === "error").map((e) => e.payload.message);
/** What the parent's model was sent about a child's work, up to its result. */
const workLine = (outs) => outs.map((o) => o.match(/(?:no work returned|work (?:not )?returned)(?:(?!\\?\nresult|\\nresult|"[,}]|\n\n|\\n\\n|Retrying )[\s\S]){0,900}/)?.[0]).filter(Boolean).at(-1) ?? "";

/** One parent, one child on the server, to the end. */
async function oneChild(label, tag, harness, cmd, { first = null, onStart, limits } = {}) {
  const kid = kidPlan(tag, "kid", cmd, onStart);
  const parent = parentPlan(tag, [kid], { first, outside: harness === "codex" });
  const session = await createSession(`E2E-P-${tag} get a helper on the server to do one step, then take its work`, harness, { limits });
  const allowed = new Set();
  // Codex asks before a command leaves its sandbox; the test answers the card as the person would.
  const end = await ended(session, 240_000, harness === "codex" ? allowed : null);
  const child = (await childrenOf(session))[0];
  observe(`${label}.parent`, `${harness} ${end.state}${allowed.size ? `, ${allowed.size} approval(s) allowed` : ""}`);
  if (!child) {
    expect(`${label}.child_on_server`, false, `no child: ${parent.outs.at(-1) ?? parent.error ?? "the parent ran no tool"} ${await errorsOf(session)}`);
    return { session, parent, kid: kid.plan, child: null };
  }
  const placement = (await eventsOf(ctx, child.session)).find((e) => e.type === "placement")?.payload;
  expect(`${label}.child_on_server`, placement?.node === server.node, `placed on ${placement?.node}`);
  observe(`${label}.work_line`, workLine(parent.outs));
  const childErrors = await errorsOf(child.session);
  if (childErrors.length) observe(`${label}.child_errors`, [childErrors, parent.outs.find((o) => /budget/.test(o))?.slice(0, 250)]);
  return { session, parent, kid: kid.plan, child };
}
const mergeOutput = (parent) => parent.outs.find((o) => o.includes("MERGEDONE")) ?? "";

function expectMerged(label, r) {
  const out = mergeOutput(r.parent);
  expect(`${label}.given_command_ran_in_parents_shell`, /EXIT=0/.test(out), out || "the parent never ran it");
  const file = inParent(r.session, "kid.txt");
  expect(`${label}.servers_file_in_parents_copy`, file?.trim() === `host=${HOSTNAME}`, `kid.txt is ${JSON.stringify(file)}`);
}

// ---------- the scripted rows ----------

let lastChild = null;

async function rowA() {
  for (const harness of ["pi", "opencode", "dsh", "codex"]) {
    const label = `a.${harness}`;
    await attempt(label, async () => {
      const r = await oneChild(label, `a-${harness}`, harness, KID.committed);
      if (!r.child) return;
      lastChild = r;
      expect(`${label}.child_committed_and_clean`, /status=\[\]/.test(r.kid.outs[0] ?? "") && /kid work/.test(r.kid.outs[0] ?? ""), r.kid.outs[0]);
      expect(`${label}.parent_told_branch_and_commit`, workLine(r.parent.outs).includes(`work returned: branch alethio/${ulidOf(r.child.session)}, commit `), workLine(r.parent.outs));
      expectMerged(label, r);
      if (harness === "codex") observe(`${label}.mode`, "approval floor none; Codex itself runs workspace-write with approval policy on-request, so the git command asks to run outside the sandbox and the test allows it");
    });
  }
  // Not judged: whether dsh's own shell can take the work when the tree's cap leaves the server room.
  await attempt("a.dsh_cap_1usd", async () => {
    const r = await oneChild("a.dsh_cap_1usd", "a-dsh-cap", "dsh", KID.committed, { limits: { ...LIMITS, budget: { ...LIMITS.budget, nanousd: 1_000_000_000 } } });
    if (r.child) observe("a.dsh_cap_1usd.given_command", `${/EXIT=0/.test(mergeOutput(r.parent)) ? "ran" : "did not run"}, kid.txt ${JSON.stringify(inParent(r.session, "kid.txt"))}`);
  });
  // The child's history starts from a snapshot of the parent's uncommitted files.
  await attempt("a.dirty_parent", async () => {
    const r = await oneChild("a.dirty_parent", "a-dirty", "pi", KID.committed, { first: "echo mine > note.txt" });
    if (!r.child) return;
    expectMerged("a.dirty_parent", r);
    expect("a.dirty_parent.parents_own_file_kept", inParent(r.session, "note.txt") === "mine\n", inParent(r.session, "note.txt"));
  });
}

async function rowB() {
  await attempt("b.uncommitted", async () => {
    const r = await oneChild("b.uncommitted", "b-dirty", "pi", KID.uncommitted);
    if (!r.child) return;
    lastChild = r;
    expect("b.uncommitted.parent_told_returned", workLine(r.parent.outs).startsWith("work returned: branch"), workLine(r.parent.outs));
    expectMerged("b.uncommitted", r);
  });
  await attempt("b.unchanged", async () => {
    const r = await oneChild("b.unchanged", "b-clean", "pi", KID.unchanged);
    if (!r.child) return;
    expect("b.unchanged.parent_told_no_changes", workLine(r.parent.outs).startsWith("no work returned: its machine reported no changes"), workLine(r.parent.outs));
  });
}

async function rowC() {
  await attempt("c", async () => {
    const kids = [kidPlan("c", "quick", `sleep 3; echo "host=$(hostname)" > quick.txt`), kidPlan("c", "slow", `sleep 25; echo "host=$(hostname)" > slow.txt`)];
    const parent = parentPlan("c", kids, { then: "idle" });
    const session = await createSession("E2E-P-c get two helpers on the server and wait for their reports", "pi");
    const end = await ended(session, 240_000);
    const children = await childrenOf(session);
    observe("c.parent", end.state);
    if (!expect("c.two_children", children.length === 2, `${children.length}: ${parent.outs.at(-1)}`)) return;
    const events = await eventsOf(ctx, session);
    const wakes = events.filter((e) => e.type === "prompt" && e.payload.origin?.kind === "wake");
    observe("c.wake_prompts", wakes.length);
    for (const c of children) {
      const branch = `work returned: branch alethio/${ulidOf(c.session)}, commit `;
      expect(`c.${c.tree.name}.report_read_by_parent`, parent.requests.some((q) => q.includes(branch)), `${c.state}; ${await errorsOf(c.session)}`);
    }
    const reportIn = children.map((c) => wakes.findIndex((w) => w.payload.text.includes(`alethio/${ulidOf(c.session)}`)));
    expect("c.reports_arrived_in_separate_turns_of_an_idle_parent", reportIn.every((i) => i >= 0) && new Set(reportIn).size === 2, `wake prompt of each report: ${reportIn}`);
  });
}

async function rowD() {
  await attempt("d", async () => {
    let online = null;
    const stillOnline = async () => (await nodesNow()).find((n) => n.node === server.node).online;
    let r;
    try {
      r = await oneChild("d", "d", "pi", KID.committed, {
        onStart: () => {
          gateway.blockGit = true;
          online = stillOnline();
        },
      });
    } finally {
      gateway.blockGit = false;
    }
    if (!r.child) return;
    observe("d.git_requests_refused", gateway.blocked);
    expect("d.link_stayed_up", (await online) === true && (await stillOnline()) === true);
    const line = workLine(r.parent.outs);
    expect("d.parent_told_not_returned_with_reason", namesBlockedGit(line), line);
    const ref = spawnSync("git", ["-C", userClone(), "rev-parse", "--verify", "-q", `origin/alethio/${ulidOf(r.child.session)}`], { encoding: "utf8" }).stdout.trim();
    const commit = line.match(/Commit ([0-9a-f]{40}) is only on machine/)?.[1];
    expect("d.line_names_the_commit_left_on_the_server", !!commit && commit !== ref, `line ${commit}, remote ${ref || "no ref"}`);
  });
}

/** git as the server's own node would, with its real token, which never leaves the server. */
const AS_SERVER = `T=$(node --no-warnings -e 'const {DatabaseSync}=require("node:sqlite");process.stdout.write(new DatabaseSync("/home/node/data/node.sqlite",{readOnly:true}).prepare("SELECT value FROM identity WHERE key=?").get("token").value)'); export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Bearer $T" GIT_TERMINAL_PROMPT=0;`;

async function rowE() {
  await attempt("e", async () => {
    if (!lastChild) {
      const r = await oneChild("e", "e-setup", "pi", KID.committed);
      if (!r.child) return;
      lastChild = r;
    }
    const own = ulidOf(lastChild.child.session);
    const other = ulidOf(lastChild.session);
    const url = (repo, pusher) => `${gateway.cp}/git/${repo}/a/${pusher}`;
    const asServer = (script, args) => inServer(`${AS_SERVER} ${script}`, args);
    const ok = await asServer(`git ls-remote "$1"`, [url("demo", own)]);
    expect("e.own_session_and_repo_allowed", ok.status === 0 && /refs\/heads\/main/.test(ok.out), ok.out);
    for (const [what, target] of [["another_repo", url("other", own)], ["another_session", url("demo", other)], ["import", url("demo", "import")]]) {
      const r = await asServer(`git ls-remote "$1"`, [target]);
      expect(`e.${what}_refused`, r.status !== 0 && /403/.test(r.out), r.out.split("\n").at(-1));
    }
    const before = git(userClone(), "rev-parse", "origin/main");
    const push = await asServer(`d=$(mktemp -d) && git clone -q "$1" $d && cd $d && echo x > trunk.txt && git add trunk.txt && git -c user.name=s -c user.email=s@example.invalid commit -qm trunk && git push origin HEAD:refs/heads/main; s=$?; rm -rf $d; exit $s`, [url("demo", own)]);
    expect("e.push_to_trunk_refused", push.status !== 0 && /trunk moves only by an import/.test(push.out) && git(userClone(), "rev-parse", "origin/main") === before, push.out.split("\n").slice(-3).join(" "));
  });
}

async function webPage(viewport) {
  browser ??= await chromium.launch();
  const context = await browser.newContext({ viewport, baseURL: stack.cp.url });
  const [name, ...value] = cookie.split("=");
  await context.addCookies([{ name, value: value.join("="), url: stack.cp.url }]);
  return context.newPage();
}

/** Clicks Remove machine on the Machines page while `busy()` says a child works on the server. */
async function removeInPage(label, busy) {
  const gone = server;
  const page = await webPage({ width: 1280, height: 900 });
  const deletes = [];
  page.on("request", (r) => r.method() === "DELETE" && deletes.push(new URL(r.url()).pathname));
  await page.goto("/machines");
  const card = page.locator(`[data-testid=machine][data-node="${gone.node}"]`);
  await card.locator("[data-testid=machine-head]").click({ timeout: 20_000 });
  await until("a child working on the server", 120_000, busy);
  // The old token, kept on the server, to try once the machine is removed.
  await inServer(`umask 077; node --no-warnings -e 'const {DatabaseSync}=require("node:sqlite");process.stdout.write(new DatabaseSync("/home/node/data/node.sqlite",{readOnly:true}).prepare("SELECT value FROM identity WHERE key=?").get("token").value)' > /tmp/old-token`);
  await card.locator("[data-testid=machine-remove]").click();
  await page.locator("[data-testid=machine-remove-confirm]").click();
  await card.waitFor({ state: "detached", timeout: 30_000 });
  await sleep(1000);
  await page.screenshot({ path: join(RUN, `${label}-machines.png`), fullPage: true });
  await page.context().close();
  expect(`${label}.delete_sent_once`, deletes.length === 1 && deletes[0] === `/api/nodes/${ulidOf(gone.node)}`, deletes);
  return gone;
}

async function afterRemoval(label, gone) {
  await until("serve on the server to exit", 30_000, () => gone.serving.code !== null).catch(() => {});
  expect(`${label}.serve_exits_2_with_the_message`, gone.serving.code === 2 && gone.lines.some((l) => l.includes(REFUSED_TOKEN)), `code ${gone.serving.code}: ${gone.lines.slice(-3).join(" | ")}`);
  await sleep(3000);
  const left = await harnessProcesses();
  expect(`${label}.no_harness_process_left`, left.length === 0, left.join(" | "));
  const code = (await inServer(`curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(cat /tmp/old-token)" "$1"; rm -f /tmp/old-token`, [`${gateway.cp}/git/demo/a/${ulidOf(lastRoot)}/info/refs?service=git-upload-pack`])).out;
  expect(`${label}.old_token_refused`, code === "401", `git answered ${code}`);
}
let lastRoot = null;

async function rowF() {
  await attempt("f", async () => {
    const kid = kidPlan("f", "kid", "echo partial > partial.txt; sleep 600");
    const parent = parentPlan("f", [kid], { then: "read" });
    const session = await createSession("E2E-P-f get a helper on the server to do one long step", "pi");
    lastRoot = session;
    const gone = await removeInPage("f", async () => (await harnessProcesses()).some((l) => l.startsWith("sleep 600")));
    const child = (await childrenOf(session))[0];
    const childEnd = await ended(child.session, 60_000);
    expect("f.child_ends_failed", childEnd.state === "failed", childEnd.state);
    await ended(session, 120_000);
    const line = workLine(parent.outs);
    observe("f.work_line", line);
    expect("f.parent_told_the_machine_was_removed", /its machine was removed from Alethio/.test(line), line || parent.outs.at(-1));
    await afterRemoval("f", gone);
    await joinServer("f.rejoin");
    expect("f.joined_again_under_the_same_name", server.node !== gone.node && (await nodesNow()).filter((n) => n.name === "server").length === 1);
    const r = await oneChild("f.again", "f-again", "pi", KID.committed);
    if (r.child) expectMerged("f.again", r);
  });
}

async function rowG() {
  await attempt("g", async () => {
    const kid = kidPlan("g", "kid", KID.committed);
    const parent = parentPlan("g", [kid], { then: "read" });
    const page = await webPage({ width: 1280, height: 900 });
    try {
      await page.goto("/new");
      await page.locator("[data-testid=prompt]").fill("E2E-P-g get a helper on the server to do one step");
      const pick = async (testid, value) => {
        await page.locator(`.task-picker:has([data-testid=${testid}]) .picker-trigger`).click();
        await page.locator(`[data-testid=${testid}] [data-value="${value}"]`).click();
      };
      await pick("new-task-node", laptop);
      await pick("new-task-workspace", "repo");
      await pick("pick-harness", "pi");
      const box = page.locator("[data-testid=new-task-allow-machines]");
      await box.waitFor({ state: "attached", timeout: 10_000 });
      await page.screenshot({ path: join(RUN, "g-new-task.png"), fullPage: true });
      if (!expect("g.allow_other_machines_visible_at_1280px", await box.isVisible(), "the 'Let agents use my other machines' checkbox is in the page but not visible at 1280 px wide (apps/web/src/shell.css hides .composer-pickers>.check from 900 px)")) return;
      await box.check();
      await page.locator("[data-testid=start]").click();
      await page.waitForURL(/\/s\/[0-9A-Z]{26}$/, { timeout: 30_000 });
      const session = `session:${page.url().split("/").at(-1)}`;
      await until("the parent to read its helper's report", 180_000, () => workLine(parent.outs) || parent.outs.some((o) => /spawn refused|no machine|not_allowed|allow-list/.test(o)));
      const child = (await childrenOf(session))[0];
      const placement = child && (await eventsOf(ctx, child.session)).find((e) => e.type === "placement")?.payload;
      expect("g.task_from_the_page_used_the_server", placement?.node === server.node, child ? `placed on ${placement?.node}` : parent.outs.at(-1));
      await api(stack, cookie, `/api/sessions/${ulidOf(session)}/cancel`, { client_request_id: rid() });
    } finally {
      await page.context().close();
    }
  });
}

// ---------- --live ----------

const LIMITS = { budget: { tokens: 3_000_000, nanousd: 200_000_000, wall_ms: 900_000 }, max_depth: 1, max_fanout: 2, max_agents: 3, max_pair_rounds: 10, max_turns: 8, send_back_rounds: 1, stuck_after_ms: 300_000, coordination_budget_pct: 10 };
const PROMPTS = [
  ["pi", "This project has a small calculator library. Have a helper on my other machine, server, write the tests for it while you write the README. When it is done, bring its work into yours and run the tests."],
  ["opencode", "Please ask a helper on my other machine, server, to add tests for the calculator functions in this project. Meanwhile, you write a short README explaining how to use them. Once the helper has finished, pull what it did into your copy and check that the tests pass."],
];

/** One natural-language task, judged by events, commits and files; returns what was wrong. */
async function liveTask(label, harness, prompt) {
  const session = await createSession(prompt, harness, { limits: LIMITS });
  lastRoot = session;
  const wrong = [];
  const need = (what, ok, detail = "") => (observe(`${label}.${what}`, ok ? "ok" : `no ${detail}`.trim().slice(0, 600)), ok || wrong.push(what), ok);
  const end = await ended(session, 960_000).catch(async (e) => (await api(stack, cookie, `/api/sessions/${ulidOf(session)}/cancel`, { client_request_id: rid() }), { state: e.message }));
  need("parent_done", end.state === "done", `${end.state} ${await errorsOf(session)}`);
  observe(`${label}.spent_usd`, ((await summaryOf(ctx, session))?.spend_nanousd ?? 0) / 1e9);
  const children = await childrenOf(session);
  let onServer = null;
  for (const c of children) if ((await eventsOf(ctx, c.session)).some((e) => e.type === "placement" && e.payload.node === server.node)) onServer ??= c;
  if (!need("helper_on_the_server", !!onServer, `${children.length} helpers`)) return wrong;
  const clone = userClone();
  const ref = `origin/alethio/${ulidOf(onServer.session)}`;
  const tip = spawnSync("git", ["-C", clone, "rev-parse", "--verify", "-q", ref], { encoding: "utf8" }).stdout.trim();
  if (!need("helpers_commit_reached_the_remote", !!tip, `${onServer.state} ${await errorsOf(onServer.session)}`)) return wrong;
  const theirs = git(clone, "diff", "--name-only", `origin/main...${tip}`).split("\n").filter(Boolean);
  observe(`${label}.helper_changed`, theirs);
  const tests = theirs.filter((f) => /test/i.test(f));
  need("helper_wrote_a_test", tests.length > 0, theirs);
  const worktree = laptopSession(session).worktree;
  need("helpers_commit_is_in_the_parents_history", spawnSync("git", ["-C", worktree, "merge-base", "--is-ancestor", tip, "HEAD"]).status === 0);
  need("helpers_tests_are_in_the_parents_copy", tests.every((f) => existsSync(join(worktree, f))), tests);
  const readme = inParent(session, "README.md");
  need("readme_written", !!readme && readme !== SEED["README.md"]);
  const check = spawnSync(process.execPath, ["--test"], { cwd: worktree, encoding: "utf8", env: { PATH: process.env.PATH }, timeout: 60_000 });
  need("tests_pass_in_the_parents_copy", check.status === 0 && /tests [1-9]/.test(check.stdout), check.stdout.split("\n").slice(-12).join(" "));
  const events = await eventsOf(ctx, session);
  need("parent_ran_the_tests", ranTests(events), "no shell call of the parent printed a test run");
  return wrong;
}

async function rowLive() {
  for (const [harness, prompt] of PROMPTS) {
    const label = `live.${harness}`;
    await attempt(label, async () => {
      let wrong = await liveTask(label, harness, prompt);
      if (wrong.length) {
        observe(`${label}.retry`, `the first attempt missed ${wrong.join(", ")}; retrying once`);
        wrong = await liveTask(`${label}.retry`, harness, prompt);
      }
      expect(`${label}.task`, wrong.length === 0, `missed ${wrong.join(", ")}`);
    });
  }
}

async function rowLiveRemove() {
  await attempt("live.f", async () => {
    // The stand-in's helper is done in a second; hold it so that there is work to cut off.
    if (SCRIPTED) await inServer("touch /tmp/hold");
    const session = await createSession(PROMPTS[0][1], "pi", { limits: LIMITS });
    lastRoot = session;
    let child = null;
    const gone = await removeInPage("live.f", async () => {
      child = (await childrenOf(session))[0];
      if (!child) {
        if (TERMINAL.has((await summaryOf(ctx, session))?.state)) throw new Error("the task ended without a helper");
        return false;
      }
      return (await eventsOf(ctx, child.session)).some((e) => e.type === "tool_call");
    });
    const childEnd = await ended(child.session, 60_000);
    expect("live.f.child_ends_failed", childEnd.state === "failed", childEnd.state);
    await ended(session, 960_000);
    const told = (await eventsOf(ctx, session)).some((e) => JSON.stringify(e.payload).includes("its machine was removed from Alethio"));
    expect("live.f.parent_was_told_the_machine_was_removed", told);
    await afterRemoval("live.f", gone);
    await joinServer("live.f.rejoin");
  });
}

// ---------- the run ----------

const SEED = {
  "README.md": "# calc\n",
  "package.json": `${JSON.stringify({ name: "calc", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "calc.js": `export const add = (a, b) => a + b;\nexport const subtract = (a, b) => a - b;\nexport const multiply = (a, b) => a * b;\nexport function divide(a, b) {\n  if (b === 0) throw new RangeError("division by zero");\n  return a / b;\n}\n`,
};

async function setupRepos() {
  const seed = join(RUN, "seed");
  mkdirSync(seed);
  for (const [f, text] of Object.entries(SEED)) writeFileSync(join(seed, f), text);
  git(seed, "init", "-q", "-b", "main");
  git(seed, "add", "-A");
  git(seed, "-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "seed");
  for (const repo of ["demo", "other"]) {
    const r = await fetch(`${stack.cp.url}/api/repos/${repo}`, { method: "PUT", headers: { cookie, "content-type": "application/json", origin: stack.cp.url }, body: JSON.stringify({ trunk: "main" }) });
    if (!r.ok) throw new Error(`PUT repo ${repo} answered ${r.status}`);
    execFileSync(NODE_BIN, ["repo", "push", repo, "--dir", seed, "--trunk", "main", "--data", stack.dirs.data], { env: { PATH: process.env.PATH }, stdio: "pipe" });
  }
}

/** --live --stand-in: the two tasks done by the scripted model, so the flow is checked with no key. */
function standIn() {
  const tests = `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "./calc.js";\ntest("add", () => assert.equal(add(1, 2), 3));\n`;
  for (const [i, [, prompt]] of PROMPTS.entries()) {
    const kid = kidPlan(`live${i}`, "kid", `[ -e /tmp/hold ] && sleep 600\ncat > calc.test.js <<'EOF'\n${tests}EOF\n${commitAll("add tests")}`);
    plan("parent", new RegExp(prompt.slice(0, 50).replace(/[.?]/g, "\\$&")), (outs) => {
      if (!outs.some((o) => /spawned \S+ \(/.test(o))) return spawnCall(kid);
      if (!outs.some((o) => o.includes("READMEDONE"))) return { sh: `printf '# calc\\nUse add, subtract, multiply and divide.\\n' > README.md; echo READMEDONE` };
      const settled = outs.find((o) => WORK_SETTLED.test(o));
      if (!settled) return outs.length > 30 ? { text: "gave up" } : { tool: "wait", args: { agents: ["kid"], timeout_ms: 20_000 } };
      const command = settled.match(GIVEN)?.[0];
      if (command && !outs.some((o) => o.includes("MERGEDONE"))) return { sh: `${command} 2>&1; node --test 2>&1; echo MERGEDONE` };
      return { text: "done" };
    });
  }
}

async function attempt(label, f) {
  try {
    await f();
  } catch (e) {
    expect(`${label}.completed`, false, e.message);
    if (opt.log) console.log(e.stack);
  }
}

/** Files under `dir` holding `KEY`, the node's secret store aside. */
function filesWithKey(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) filesWithKey(p, out);
    else if (e.isFile() && !/node\.sqlite/.test(e.name) && statSync(p).size < 64 << 20 && readFileSync(p).includes(KEY)) out.push(p);
  }
  return out;
}

async function main() {
  mkdirSync(join(RUN, "logs"), { recursive: true });
  mkdirSync(join(RUN, "clones"));
  const taken = await portsFree(PORT, 5);
  if (taken !== null) throw new Error(`port ${taken} is taken`);
  for (const f of [NODE_BIN, SERVER_BIN, ...SERVER_HARNESSES.map((h) => join(HARNESS_TREES, h, "node_modules"))]) if (!existsSync(f)) throw new Error(`${f} is missing; run without --no-build`);
  // Internal when the model is scripted: the server then has no route anywhere but to this host.
  await docker(["network", "create", "--label", LABEL, ...(SCRIPTED ? ["--internal"] : []), NET]);
  const ip = await docker(["network", "inspect", NET, "--format", "{{(index .IPAM.Config 0).Gateway}}"]);
  gateway = await startGateway(ip);
  stack = await startStack({ run: RUN, port: PORT, nodeBin: NODE_BIN, log: opt.log });
  stack.openai.script(...Array.from({ length: 2000 }, () => scripted));
  stack.anthropic.script(...Array.from({ length: 2000 }, () => scripted));
  await restartNode(stack, { extra: ["--claude-bin", "none", ...serveArgs()], env: proxyEnv() });
  cookie = await claimDevice(stack);
  ctx = { stack, cookie };
  laptop = execFileSync(NODE_BIN, ["identity", "--data", stack.dirs.data], { encoding: "utf8" }).split(" ")[1].trim();
  if (LIVE) {
    const secrets = (args, input = "") => execFileSync(NODE_BIN, ["secrets", ...args, "--data", stack.dirs.data], { input, env: { PATH: process.env.PATH }, stdio: ["pipe", "pipe", "pipe"] });
    secrets(["set", "provider/deepseek", "--stdin"], `${KEY}\n`);
    secrets(["delete", "provider/openrouter"]);
  }
  await until("the laptop's harness probes", 90_000, async () => (await nodesNow()).find((n) => n.node === laptop)?.capabilities.harnesses.filter((h) => SERVER_HARNESSES.includes(h.id)).every((h) => h.state === "ready"));
  await setupRepos();
  await docker(["run", "-d", "--init", "--name", BOX, "--label", LABEL, "--hostname", HOSTNAME, "--network", NET, "-u", "node", "-w", "/home/node", "-v", `${SERVER_BIN}:/usr/local/bin/alethio-node:ro`, ...SERVER_HARNESSES.flatMap((h) => ["-v", `${join(HARNESS_TREES, h)}:/opt/alethio/harness/${h}:ro`]), ...(SCRIPTED ? ["-v", `${gateway.ca}:/ca.pem:ro`] : []), "--entrypoint", "sleep", IMAGE, "infinity"]);
  boxed = true;
  await joinServer("setup");
  observe("setup.machines", `laptop ${laptop} (this host), server ${server.node} (container ${HOSTNAME})`);
  observe("setup.model", SCRIPTED ? "scripted, at api.deepseek.com through the run's proxy" : "DeepSeek, key on stdin to secrets set on both machines");
  if (STAND_IN) standIn();

  const rows = LIVE ? { l: rowLive, f: rowLiveRemove } : { a: rowA, b: rowB, c: rowC, d: rowD, e: rowE, f: rowF, g: rowG };
  for (const [key, row] of Object.entries(rows)) if (ONLY.has(key)) await row();

  if (SCRIPTED) observe("proxy_refused_hosts", [...gateway.refused]);
}

let crashed = null;
try {
  await main();
} catch (e) {
  crashed = e.message;
  console.log(e.stack);
}
try {
  if (stack && server) observe("server_log_tail", server.lines.slice(-4));
  if (KEY) {
    const local = filesWithKey(RUN);
    // The server's disk is searched in place; the key goes in on stdin.
    const scan = boxed ? await inServer(KEY_SCAN, ["/home/node", "/tmp"], `${KEY}\n`) : { status: 0, out: "" };
    // KEY_SCAN itself exits 0: anything else is Docker's error, not a file holding the key.
    const remote = scan.status === 0 ? scan.out : "";
    if (scan.status !== 0) crashed ??= `key scan: could not search the server: ${scan.out.slice(-300)}`;
    expect("key_not_in_logs_or_work_files", !local.length && !remote, [...local, remote].filter(Boolean));
  }
} catch (e) {
  crashed ??= `key scan: ${e.message}`;
}
await browser?.close();
for (const s of servers) s.proc.kill("SIGTERM");
await stack?.stop();
for (const s of gateway?.servers ?? []) (s.closeAllConnections?.(), s.close());
if (opt.keep) observe("kept", `container ${BOX}, network ${NET}`);
else {
  spawnSync("docker", ["rm", "-f", BOX]);
  spawnSync("docker", ["network", "rm", NET]);
}
if (crashed) failures.push(crashed);
if (!checks) failures.push("no check ran");
console.log(failures.length ? `VERDICT: FAIL ${failures.length}: ${failures.join("; ").slice(0, 1500)}` : `VERDICT: PASS rows ${[...ONLY].join(",")}${STAND_IN ? " (stand-in model, not DeepSeek)" : ""}`);
process.exit(failures.length ? 1 : 0);
