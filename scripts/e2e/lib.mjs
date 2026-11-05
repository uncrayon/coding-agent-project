// Process and storage helpers for scripts/e2e/m1.mjs: the control plane through dev-local.sh,
// the node binary under an allowlisted env, and read-only views of the SQLite files and git.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const root = join(import.meta.dirname, "../..");

const PY_QUERY = `
import json, sqlite3, sys
c = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
c.row_factory = sqlite3.Row
print(json.dumps([dict(r) for r in c.execute(sys.argv[2], json.loads(sys.argv[3]))]))`;

/** Rows of `sql` from a SQLite file, read with python3 like the M0-1 checks. */
export function sqlite(file, sql, params = []) {
  return JSON.parse(execFileSync("python3", ["-c", PY_QUERY, file, sql, JSON.stringify(params)], { encoding: "utf8" }));
}

/** The SessionDO file that holds `session`'s log, found by its deterministic prompt eid. */
export function sessionDbFile(cpDir, session) {
  const dir = join(cpDir, "control-plane-SessionDO");
  const ulid = session.slice("session:".length);
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".sqlite") || f === "metadata.sqlite") continue;
    const hit = sqlite(join(dir, f), "SELECT count(*) AS n FROM sqlite_master WHERE name = 'events'")[0].n
      && sqlite(join(dir, f), "SELECT 1 FROM events WHERE eid = ?", [`cp/${ulid}/prompt`]).length;
    if (hit) return join(dir, f);
  }
  throw new Error(`no SessionDO file holds ${session}`);
}

export function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
}

/** Lines of a child's stream, each stamped with the wall clock when it arrived. */
function collect(stream, sink, echo) {
  createInterface({ input: stream }).on("line", (line) => {
    sink.push({ at: Date.now(), line });
    if (echo) process.stderr.write(`${echo} ${line}\n`);
  });
}

/**
 * The control plane, run through scripts/dev-local.sh on a fixed data dir. The first start
 * creates the dir, so it mints the bootstrap codes and enrolls the node through `enrollCmd`.
 */
export class ControlPlane {
  constructor({ data, port, listen, enrollCmd, log }) {
    Object.assign(this, { data, port, listen, enrollCmd, log });
    this.url = `http://127.0.0.1:${port}`;
    this.lanUrl = `http://${listen}`;
    this.lines = [];
  }

  async start() {
    const args = ["--data", this.data, "--port", String(this.port), "--listen", this.listen];
    if (this.enrollCmd) args.push("--enroll-node-cmd", this.enrollCmd);
    this.proc = spawn(join(root, "scripts/dev-local.sh"), args, { stdio: ["ignore", "pipe", "pipe"] });
    const lines = [];
    collect(this.proc.stdout, lines, this.log && "[cp]");
    collect(this.proc.stderr, this.lines, this.log && "[cp!]");
    this.exited = new Promise((r) => this.proc.on("exit", (code, signal) => r(code ?? signal)));
    const want = this.enrollCmd ? /^ENROLL_NODE exit=/ : /^LISTENING http:\/\/127/;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const done = lines.find((l) => want.test(l.line));
      if (done) break;
      if (this.proc.exitCode !== null || Date.now() > deadline) throw new Error(`dev-local did not start: ${[...lines, ...this.lines].map((l) => l.line).join("\n")}`);
      await sleep(50);
    }
    const value = (re) => lines.map((l) => l.line.match(re)?.[1]).find(Boolean);
    this.pid = Number(value(/^WORKERD_PID (\d+)/));
    this.deviceCode ??= value(/^PAIRING_CODE (\S+) kind=device/);
    const enrolled = value(/^ENROLL_NODE exit=(\d+)/);
    if (this.enrollCmd && enrolled !== "0") throw new Error(`node enroll exited ${enrolled}`);
    this.enrollCmd = null;
    this.startedAt = Date.now();
  }

  /** `kill -9` workerd, as a crash. dev-local exits with it. */
  async kill9() {
    this.killedAt = Date.now();
    process.kill(this.pid, "SIGKILL");
    await this.exited;
  }

  /** SIGTERM, waiting for workerd to exit on its own. Every socket must be closed first. */
  async stopClean(ms = 15_000) {
    process.kill(this.pid, "SIGTERM");
    const code = await Promise.race([this.exited, sleep(ms).then(() => "timeout")]);
    if (code === "timeout") {
      process.kill(this.pid, "SIGKILL");
      await this.exited;
      return false;
    }
    return true;
  }
}

/** The env the node runs under: the M0-3 allowlist and the model endpoint, which defaults to DeepSeek through the injecting proxy. */
export function nodeEnv(home) {
  const pass = ["PATH", "LANG", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];
  const env = Object.fromEntries(pass.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  return {
    ...env,
    LANG: env.LANG ?? "C.UTF-8",
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    ANTHROPIC_BASE_URL: process.env.ALETHIO_E2E_BASE_URL ?? "https://api.deepseek.com/anthropic",
    ANTHROPIC_AUTH_TOKEN: process.env.ALETHIO_E2E_AUTH_TOKEN ?? "proxy-injected",
  };
}

export class Node {
  constructor({ bin, data, home, log }) {
    Object.assign(this, { bin, data, home, log });
    this.lines = [];
  }

  start() {
    this.proc = spawn(this.bin, ["serve", "--data", this.data], { env: nodeEnv(this.home), stdio: ["ignore", "inherit", "pipe"] });
    collect(this.proc.stderr, this.lines, this.log && "[node]");
    this.exited = new Promise((r) => this.proc.on("exit", (code, signal) => r(code ?? signal)));
  }

  welcomes(after = 0) {
    return this.lines.filter((l) => l.at >= after && l.line === "connector: welcomed");
  }

  async stop() {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    this.proc.kill("SIGTERM");
    await Promise.race([this.exited, sleep(5000)]);
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.kill("SIGKILL");
      await this.exited;
    }
  }

  db = () => join(this.data, "node.sqlite");

  wire(ulid) {
    const f = join(this.data, "wire", `${ulid}.jsonl`);
    return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  }
}

/** Pids whose process group is `pgid`, from /proc. */
export function groupMembers(pgid) {
  const out = [];
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(fields[2]) === pgid && fields[0] !== "Z") out.push(Number(pid));
    } catch {}
  }
  return out;
}

export function lanAddress() {
  const addr = execFileSync("hostname", ["-I"], { encoding: "utf8" }).trim().split(/\s+/)[0];
  if (!addr) throw new Error("hostname -I gave no address");
  return addr;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function p95(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
}
