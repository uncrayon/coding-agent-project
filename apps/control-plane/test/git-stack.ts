// A real workerd serving dist/worker.js on workerd.capnp, the bundle every target runs. Stock git drives it.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { bootstrapCodes } from "../dev/codes.ts";
import { appDir, onFreePort, startWorkerd } from "../dev/workerd.ts";
import { readSqlite, writeSqlite } from "./lib.ts";

const run = promisify(execFile);
const MIB = 1 << 20;

let built = false;

/** Builds dist/worker.js, the bundle every target runs, once per test process if absent. */
function bundle(): void {
  // The build's report goes to stderr: stdout carries the repo-stack fixture's one JSON line.
  if (!built && !existsSync(join(appDir, "dist", "worker.js"))) execFileSync(process.execPath, [join(appDir, "build.mjs")], { stdio: ["ignore", 2, 2] });
  built = true;
}

export interface GitStack {
  url: string;
  data: string;
  /** The paired node and its bearer for /git; the device cookie and origin for /api. */
  node: string;
  token: string;
  cookie: string;
  origin: string;
  /** A scratch directory removed by `stop`. */
  tmp: string;
  /** `http://…/git/<repo>/a/<pusher>`. */
  remote(repo: string, pusher: string): string;
  /** git with a node bearer on every request (`token`, else the paired node's), no system or global config. */
  git(cwd: string, args: string[], o?: { input?: string; ok?: boolean; token?: string }): Promise<{ code: number; out: string }>;
  /** Enrolls another node. It is not the home machine. */
  enroll(name: string): Promise<{ node: string; token: string }>;
  /** The ulid of a new session on `repo`, pinned to `node` (else the paired one): a pusher git accepts from that node. */
  session(repo: string, node?: string): Promise<string>;
  api(path: string, o?: { method?: string; body?: unknown; cookie?: string | null; origin?: string | null }): Promise<{ status: number; body: any }>;
  sql<T = Record<string, unknown>>(query: string, cls?: string): T[];
  /** Rewrites rows while workerd is stopped, then starts it again. */
  edit(statements: string[], where: string, cls?: string): Promise<void>;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

export const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

/** workerd on dist/worker.js on a free port, with a paired node and device. */
export async function gitStack(): Promise<GitStack> {
  bundle();
  const tmp = mkdtempSync(join(tmpdir(), "git-stack-"));
  const data = join(tmp, "data");
  const home = join(tmp, "home");
  mkdirSync(home);
  const codes = bootstrapCodes();
  const started = await onFreePort(async (port) => {
    const url = `http://127.0.0.1:${port}`;
    const env = { ALETHIO_ORIGINS: url, ALETHIO_BOOTSTRAP_CODES: codes.env };
    return { port, url, env, wd: await startWorkerd({ data, port, env, quiet: true }) };
  });
  const { port, url, env } = started;
  let wd = started.wd;
  const claim = async (code: string, kind: string, name = kind) => {
    const r = await fetch(`${url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", ...(kind === "device" ? { origin: url } : {}) }, body: JSON.stringify({ code, kind, name }) });
    if (r.status !== 200) throw new Error(`claim ${kind}: ${r.status} ${await r.text()}`);
    return { body: (await r.json()) as { token?: string; node?: string }, cookie: r.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };
  const paired = (await claim(codes.node.code, "node")).body;
  const token = paired.token!;
  const cookie = (await claim(codes.device.code, "device")).cookie;
  const s: GitStack = {
    url,
    data,
    node: paired.node!,
    token,
    cookie,
    origin: url,
    tmp,
    remote: (repo, pusher) => `${url}/git/${repo}/a/${pusher}`,
    async git(cwd, args, o = {}) {
      const argv = ["-c", `http.extraHeader=Authorization: Bearer ${o.token ?? token}`, "-c", "init.defaultBranch=main", ...args];
      try {
        const p = run("git", argv, { cwd, env: { ...process.env, ...GIT_ENV, HOME: home }, maxBuffer: 256 * MIB });
        if (o.input !== undefined) {
          p.child.stdin!.end(o.input);
        }
        const r = await p;
        return { code: 0, out: `${r.stdout}${r.stderr}` };
      } catch (e) {
        const err = e as { code: number; stdout: string; stderr: string };
        if (o.ok !== false) throw new Error(`git ${args.join(" ")} failed (${err.code}):\n${err.stdout}${err.stderr}`);
        return { code: typeof err.code === "number" ? err.code : 1, out: `${err.stdout}${err.stderr}` };
      }
    },
    async api(path, o = {}) {
      const method = o.method ?? (o.body === undefined ? "GET" : "POST");
      const headers: Record<string, string> = {};
      if (o.body !== undefined) headers["content-type"] = "application/json";
      const c = o.cookie === undefined ? cookie : o.cookie;
      if (c) headers.cookie = c;
      const origin = o.origin === undefined ? (method === "GET" ? null : url) : o.origin;
      if (origin) headers.origin = origin;
      const r = await fetch(`${url}${path}`, { method, headers, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) });
      const text = await r.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON.
      }
      return { status: r.status, body };
    },
    async enroll(name) {
      const minted = await s.api("/api/pair/codes", { body: { kind: "node" } });
      if (minted.status !== 200) throw new Error(`mint node: ${minted.status} ${JSON.stringify(minted.body)}`);
      const n = (await claim(minted.body.code, "node", name)).body;
      return { node: n.node!, token: n.token! };
    },
    async session(repo, node = s.node) {
      const r = await s.api("/api/sessions", { body: { client_request_id: `crq-${Math.random()}`, prompt: "use git", node, harness: "codex", model: "deepseek-flash", repo: { provider: "remote", repo, base: "refs/heads/main" } } });
      if (r.status !== 200) throw new Error(`session on ${repo}: ${r.status} ${JSON.stringify(r.body)}`);
      return String(r.body.session).slice("session:".length);
    },
    sql: (query, cls = "RepoDO") => readSqlite(data, cls, query) as never,
    async edit(statements, where, cls = "RepoDO") {
      await wd.kill();
      writeSqlite(data, cls, statements, where);
      wd = await startWorkerd({ data, port, env, quiet: true });
    },
    async restart() {
      await wd.kill();
      wd = await startWorkerd({ data, port, env, quiet: true });
    },
    async stop() {
      await wd.kill();
      rmSync(tmp, { recursive: true, force: true });
    },
  };
  return s;
}

/** A local repository with one commit per entry of `files`, on branch `main`. */
export function seedRepo(dir: string, commits: Record<string, string>[]): void {
  const env = { ...process.env, ...GIT_ENV, HOME: tmpdir() };
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env });
  for (const files of commits) {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    execFileSync("git", ["add", "-A"], { cwd: dir, env });
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", Object.keys(files).join(" ") || "empty"], { cwd: dir, env });
  }
}

/**
 * A proxy in front of workerd that holds every receive-pack POST until `release()`. Pushes started
 * through it fetch their advertisement at once, so held pushes have all seen the same refs and
 * race at the server's CAS when released.
 */
export interface PushGate {
  url: string;
  /** Resolves once `n` POSTs are held. */
  held(n: number): Promise<void>;
  release(): void;
  close(): Promise<void>;
}

export async function pushGate(target: string): Promise<PushGate> {
  const { createServer } = await import("node:http");
  let held: (() => void)[] = [];
  let waiter: { n: number; resolve: () => void } | null = null;
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (b: Buffer) => parts.push(b));
    req.on("end", () => {
      const go = async () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && !["host", "connection", "content-length", "transfer-encoding"].includes(k)) headers[k] = v;
        const r = await fetch(`${target}${req.url}`, { method: req.method ?? "GET", headers, ...(req.method === "POST" ? { body: Buffer.concat(parts) } : {}) });
        res.writeHead(r.status, Object.fromEntries(r.headers));
        res.end(Buffer.from(await r.arrayBuffer()));
      };
      if (req.method !== "POST" || !req.url?.endsWith("/git-receive-pack")) return void go();
      held.push(() => void go());
      if (waiter && held.length >= waiter.n) waiter.resolve();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    held: (n) => (held.length >= n ? Promise.resolve() : new Promise((resolve) => (waiter = { n, resolve }))),
    release() {
      const all = held;
      held = [];
      for (const f of all) f();
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
}
