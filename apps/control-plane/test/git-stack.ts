// A real workerd serving dist/worker.js on workerd.capnp, the bundle every target runs. Stock git drives it.
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { bootstrapCodes } from "../dev/codes.ts";
import { appDir, capnp, workerdBin } from "../dev/workerd.ts";
import { readSqlite, writeSqlite } from "./lib.ts";

const run = promisify(execFile);
const MIB = 1 << 20;

let built = false;

/** workerd.capnp on dist/worker.js, the bundle every target runs; built once per test process if absent. */
function bundle(): string {
  if (!built && !existsSync(join(appDir, "dist", "worker.js"))) execFileSync(process.execPath, [join(appDir, "build.mjs")], { stdio: "inherit" });
  built = true;
  return capnp;
}

async function serve(capnp: string, data: string, port: number, env: Record<string, string>): Promise<{ proc: ChildProcess; exited: Promise<unknown> }> {
  mkdirSync(data, { recursive: true });
  const args = ["serve", capnp, "--control-fd=3", "-s", `http=127.0.0.1:${port}`, "-s", "lan=127.0.0.1:0", "-d", `do-disk=${data}`];
  const proc = spawn(workerdBin, args, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env }, stdio: ["ignore", "inherit", "pipe", "pipe"] });
  const stderr: string[] = [];
  createInterface({ input: proc.stderr! }).on("line", (l) => stderr.push(l));
  const exited = new Promise((r) => proc.on("exit", r));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`workerd did not listen: ${stderr.join("\n")}`)), 10_000);
    createInterface({ input: proc.stdio[3] as NodeJS.ReadableStream }).on("line", (line) => {
      if ((JSON.parse(line) as { socket: string }).socket === "http") {
        clearTimeout(timer);
        resolve();
      }
    });
    void exited.then(() => reject(new Error(`workerd exited: ${stderr.join("\n")}`)));
  });
  return { proc, exited };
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
  /** git with the node bearer on every request, no system or global config. */
  git(cwd: string, args: string[], o?: { input?: string; ok?: boolean }): Promise<{ code: number; out: string }>;
  api(path: string, o?: { method?: string; body?: unknown; cookie?: string | null; origin?: string | null }): Promise<{ status: number; body: any }>;
  sql<T = Record<string, unknown>>(query: string, cls?: string): T[];
  /** Rewrites rows while workerd is stopped, then starts it again. */
  edit(statements: string[], where: string): Promise<void>;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

export const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

export async function gitStack(port: number): Promise<GitStack> {
  bundle();
  const tmp = mkdtempSync(join(tmpdir(), "git-stack-"));
  const data = join(tmp, "data");
  const home = join(tmp, "home");
  mkdirSync(home);
  const url = `http://127.0.0.1:${port}`;
  const codes = bootstrapCodes();
  const env = { ALETHIO_ORIGINS: url, ALETHIO_BOOTSTRAP_CODES: codes.env };
  let wd = await serve(capnp, data, port, env);
  const claim = async (code: string, kind: string) => {
    const r = await fetch(`${url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", ...(kind === "device" ? { origin: url } : {}) }, body: JSON.stringify({ code, kind, name: kind }) });
    if (r.status !== 200) throw new Error(`claim ${kind}: ${r.status} ${await r.text()}`);
    return { body: (await r.json()) as { token?: string; node?: string }, cookie: r.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };
  const paired = (await claim(codes.node.code, "node")).body;
  const token = paired.token!;
  const cookie = (await claim(codes.device.code, "device")).cookie;
  const stopWd = async () => {
    wd.proc.kill("SIGTERM");
    await Promise.race([wd.exited, new Promise((r) => setTimeout(r, 2000))]);
    if (wd.proc.exitCode === null && wd.proc.signalCode === null) wd.proc.kill("SIGKILL");
    await wd.exited;
  };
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
      const argv = ["-c", `http.extraHeader=Authorization: Bearer ${token}`, "-c", "init.defaultBranch=main", ...args];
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
    sql: (query, cls = "RepoDO") => readSqlite(data, cls, query) as never,
    async edit(statements, where) {
      await stopWd();
      writeSqlite(data, "RepoDO", statements, where);
      wd = await serve(capnp, data, port, env);
    },
    async restart() {
      await stopWd();
      wd = await serve(capnp, data, port, env);
    },
    async stop() {
      await stopWd();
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
