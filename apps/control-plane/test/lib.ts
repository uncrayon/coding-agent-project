import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bootstrapCodes, mintCode } from "../dev/codes.ts";
import { onFreePort, startWorkerd, type Workerd } from "../dev/workerd.ts";

export interface Stack {
  data: string;
  port: number;
  origin: string;
  env: Record<string, string>;
  codes: { node: string; device: string; viewer: string };
  wd: Workerd;
  url: string;
  restart(signal?: NodeJS.Signals): Promise<void>;
  stop(): Promise<void>;
  api(path: string, o?: Req): Promise<Res>;
  sql<T = Record<string, unknown>>(cls: "UserDO" | "SessionDO" | "NodeDO", query: string, file?: string): T[];
}

export interface Req {
  method?: string;
  body?: unknown;
  cookie?: string;
  origin?: string | null;
  headers?: Record<string, string>;
}

export interface Res {
  status: number;
  body: any;
  headers: Headers;
}

/**
 * A real workerd on a free port and a fresh data dir, with bootstrap codes for one node and one
 * device. With `ALETHIO_CP_ID` in `env`, its `ALETHIO_CP_URL` is its own URL unless `env` names one.
 */
export async function stack(env: Record<string, string> = {}): Promise<Stack> {
  const data = mkdtempSync(join(tmpdir(), "cp-test-"));
  const { node, device, env: bootstrap } = bootstrapCodes();
  const viewer = mintCode("viewer", [node.id, device.id]);
  const { port, origin, fullEnv, wd } = await onFreePort(async (port) => {
    const origin = `http://127.0.0.1:${port}`;
    const fullEnv = { ALETHIO_ORIGINS: origin, ALETHIO_BOOTSTRAP_CODES: `${bootstrap},${viewer.entry}`, ...(env.ALETHIO_CP_ID ? { ALETHIO_CP_URL: origin } : {}), ...env };
    return { port, origin, fullEnv, wd: await startWorkerd({ data, port, env: fullEnv, quiet: true }) };
  });
  const s: Stack = {
    data,
    port,
    origin,
    env: fullEnv,
    codes: { node: node.code, device: device.code, viewer: viewer.code },
    wd,
    url: origin,
    async restart(signal = "SIGTERM") {
      await s.wd.kill(signal);
      s.wd = await startWorkerd({ data, port, env: s.env, quiet: true });
    },
    async stop() {
      await s.wd.kill();
      rmSync(data, { recursive: true, force: true });
    },
    async api(path, o = {}) {
      const headers: Record<string, string> = { ...o.headers };
      if (o.body !== undefined) headers["content-type"] = "application/json";
      if (o.cookie) headers.cookie = o.cookie;
      const method = o.method ?? (o.body === undefined ? "GET" : "POST");
      const origin = o.origin === undefined ? (method === "GET" ? null : s.origin) : o.origin;
      if (origin) headers.origin = origin;
      const r = await fetch(`${s.url}${path}`, { method, headers, ...(o.body === undefined ? {} : { body: typeof o.body === "string" ? o.body : JSON.stringify(o.body) }) });
      const text = await r.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON.
      }
      return { status: r.status, body, headers: r.headers };
    },
    sql(cls, query, file) {
      return readSqlite(data, cls, query, file) as never;
    },
  };
  return s;
}

const objectFiles = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite");
const missingSchema = (e: unknown) => /no such (table|column)/.test(String(e));

/**
 * Rows from a Durable Object's SQLite file, read with node:sqlite (upstream SQLite: Apple's can't
 * open a WAL file read-only once its -shm is gone). A reader waits out workerd's locks, such as its
 * WAL recovery right after a restart, instead of failing with "database is locked".
 */
export function readSqlite(data: string, cls: string, query: string, file?: string): Record<string, unknown>[] {
  const dir = join(data, `control-plane-${cls}`);
  return (file ? [file] : objectFiles(dir)).flatMap((f) => {
    const db = new DatabaseSync(join(dir, f), { readOnly: true, timeout: 5_000 });
    try {
      return db.prepare(query).all().map((r) => ({ ...r }));
    } catch (e) {
      if (missingSchema(e)) return [];
      throw e;
    } finally {
      db.close();
    }
  });
}

/** Writes to a DO's SQLite file. Only while workerd is stopped. */
export function writeSqlite(data: string, cls: string, statements: string[], where: string): void {
  const dir = join(data, `control-plane-${cls}`);
  for (const f of objectFiles(dir)) {
    const db = new DatabaseSync(join(dir, f));
    try {
      if (!db.prepare(where).get()) continue;
      const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, 5) = 'repl_'").all() as { name: string }[];
      for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
      db.exec("BEGIN");
      for (const st of statements) db.exec(st);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  }
}

export async function claimDevice(s: Stack, code = s.codes.device, name = "phone"): Promise<{ device: string; cookie: string; res: Res }> {
  const res = await s.api("/api/pair/claim", { body: { code, kind: "device", name } });
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { device: res.body.device, cookie, res };
}

/** The desktop's claim: a viewer, whose cookie has scope `view`. */
export async function claimViewer(s: Stack, code = s.codes.viewer, name = "Desktop"): Promise<{ device: string; cookie: string; res: Res }> {
  const res = await s.api("/api/pair/claim", { body: { code, kind: "viewer", name } });
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { device: res.body.device, cookie, res };
}

/** A claim of any device kind; the cookie is the credential. */
export async function claimAs(s: Stack, kind: "device" | "viewer" | "desktop", code: string, name: string = kind): Promise<{ device: string; cookie: string; res: Res }> {
  const res = await s.api("/api/pair/claim", { body: { code, kind, name } });
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { device: res.body.device, cookie, res };
}

/** A code of `kind` minted by a phone and claimed at once, as Settings, Pair and the setup window do. */
export async function mintAndClaim(s: Stack, phone: string, kind: "device" | "viewer" | "desktop", name: string = kind): Promise<{ device: string; cookie: string }> {
  const minted = await s.api("/api/pair/codes", { body: { kind }, cookie: phone });
  if (minted.status !== 200) throw new Error(`mint ${kind}: ${minted.status} ${JSON.stringify(minted.body)}`);
  const c = await claimAs(s, kind, minted.body.code, name);
  if (c.res.status !== 200) throw new Error(`claim ${kind}: ${c.res.status} ${JSON.stringify(c.res.body)}`);
  return c;
}

export async function claimNode(s: Stack, code = s.codes.node, name = "laptop"): Promise<{ node: string; token: string; res: Res }> {
  const res = await s.api("/api/pair/claim", { body: { code, kind: "node", name }, origin: null });
  return { node: res.body.node, token: res.body.token, res };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(what: string, f: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

export interface Paired {
  cookie: string;
  device: string;
  node: string;
  token: string;
}

export async function paired(s: Stack): Promise<Paired> {
  const d = await claimDevice(s);
  const n = await claimNode(s);
  return { cookie: d.cookie, device: d.device, node: n.node, token: n.token };
}

export async function createSession(s: Stack, p: Paired, clientRequestId = `crq-${Math.random()}`, prompt = "create hello.txt containing hi"): Promise<string> {
  const r = await s.api("/api/sessions", {
    cookie: p.cookie,
    body: {
      client_request_id: clientRequestId,
      prompt,
      node: p.node,
      harness: "claude-code",
      model: "deepseek-flash",
      repo: { provider: "node_local", node: p.node, name: "scratch" },
    },
  });
  if (r.status !== 200) throw new Error(`create session: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.session;
}

export async function events(s: Stack, p: Paired, session: string, after = 0): Promise<any[]> {
  const r = await s.api(`/api/sessions/${session.slice("session:".length)}/events?after=${after}`, { cookie: p.cookie });
  if (r.status !== 200) throw new Error(`events: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.events;
}
