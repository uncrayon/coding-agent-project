// Real workerd deployments for the replication suites. Each runs the bundle
// built from src/index.ts plus test-only methods for calling a DO directly.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bootstrapCodes } from "../dev/codes.ts";
import { buildBundle, onFreePort, startWorkerd, type Workerd } from "../dev/workerd.ts";

export const SECRET = "repl-test-secret-0123456789abcdef";

/** The Worker entry plus `/__test/*`: direct method calls and raw SQL inside a DO. Never shipped. */
const TEST_ENTRY = `
import base, * as app from "./index.ts";
import { replRoute } from "./repl/routes.ts";
type Any = any;
const CLASSES: Record<string, Any> = { UserDO: app.UserDO, RegistryDO: app.RegistryDO, SessionDO: app.SessionDO, SwarmDO: app.SwarmDO, TaskBoardDO: app.TaskBoardDO, TopicDO: app.TopicDO, RepoDO: app.RepoDO };
const NS: Record<string, string> = { UserDO: "USER", RegistryDO: "REGISTRY", SessionDO: "SESSION", SwarmDO: "SWARM", TaskBoardDO: "BOARD", TopicDO: "TOPIC", RepoDO: "REPO", NodeDO: "NODE" };
function testable(C: Any): Any {
  return class extends C {
    __pending() { return (this as Any).ctx.storage.sql.exec("SELECT count(*) AS n FROM repl_pending").one().n; }
    __sql(stmts: string[], cmd: Any, install: boolean) {
      const ctx = (this as Any).ctx; const repl = (this as Any).repl;
      const out = ctx.storage.transactionSync(() => {
        for (const s of stmts) ctx.storage.sql.exec(s);
        if (install) repl.obj.install();
        return repl.obj.commit(cmd ?? null);
      });
      if (out.length) repl.net.kick();
      return out;
    }
    __query(q: string) { return (this as Any).ctx.storage.sql.exec(q).toArray(); }
    __install() { (this as Any).repl.obj.install(); return true; }
    // The second call starts while the first is at its first await. \`before\` runs ahead of both with
    // nothing between, so this object's own alarm cannot act on it first.
    async __interleave(a: string, aArgs: Any[], b: string, bArgs: Any[], before: string[] = []) {
      for (const s of before) (this as Any).ctx.storage.sql.exec(s);
      const first = (this as Any)[a](...aArgs);
      const second = (this as Any)[b](...bArgs);
      return [await first, await second];
    }
    __alarm() { return (this as Any).ctx.storage.getAlarm(); }
  };
}
export const UserDO = testable(app.UserDO);
export const RegistryDO = testable(app.RegistryDO);
export class SessionDO extends testable(app.SessionDO) {
  // The next append() waits for __releaseAppend(); __appends counts the calls that reached this object.
  __holdAppend() { const me = this as Any; me.appends = 0; me.held = new Promise((r) => (me.release = r)); }
  __releaseAppend() { (this as Any).release(); }
  __appends() { return (this as Any).appends; }
  append(from: Any, events: Any) {
    const me = this as Any; const held = me.held; me.held = null; me.appends = (me.appends ?? 0) + 1;
    return held ? held.then(() => super.append(from, events)) : super.append(from, events);
  }
}
export const SwarmDO = testable(app.SwarmDO);
export const TaskBoardDO = testable(app.TaskBoardDO);
export const TopicDO = testable(app.TopicDO);
export const RepoDO = testable(app.RepoDO);
export class NodeDO extends (app.NodeDO as Any) {
  // The next revoke() throws, as an unreachable NodeDO would.
  __failRevoke() { (this as Any).failRevoke = true; }
  revoke() {
    if ((this as Any).failRevoke) { (this as Any).failRevoke = false; throw new Error("revoke failed"); }
    return super.revoke();
  }
}
export default {
  async fetch(req: Request, env: Any): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/__test/call") {
      const { cls, name, method, args } = await req.json() as Any;
      const ns = env[NS[cls]];
      const stub = ns.get(ns.idFromName(name));
      let result: Any = null, error: string | null = null;
      try { result = await stub[method](...args); } catch (e) { error = String((e as Error).message ?? e); }
      let out: Any;
      try { out = JSON.stringify({ result, error }); } catch { out = JSON.stringify({ result: "unserializable", error }); }
      return new Response(out, { headers: { "content-type": "application/json" } });
    }
    return base.fetch(req, env);
  },
};
`;

let built: Promise<string> | null = null;
/** The test bundle, built once per test process. */
export function testBundle(): Promise<string> {
  if (!built) {
    const dir = mkdtempSync(join(tmpdir(), "repl-bundle-"));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    built = buildBundle({ source: TEST_ENTRY }, dir);
  }
  return built;
}

export interface Deployment {
  cp: string;
  index: number;
  port: number;
  url: string;
  data: string;
  env: Record<string, string>;
  wd: Workerd;
  codes: { node: string; device: string };
  restart(signal?: NodeJS.Signals): Promise<void>;
  stop(): Promise<void>;
}

/** Deployment `cp` with index `index` on a free port. */
export async function deployment(cp: string, index: number, extra: Record<string, string> = {}): Promise<Deployment> {
  const config = await testBundle();
  const data = mkdtempSync(join(tmpdir(), `repl-${cp}-`));
  const { node, device, env: codes } = bootstrapCodes();
  const { port, url, env, wd } = await onFreePort(async (port) => {
    const url = `http://127.0.0.1:${port}`;
    const env = {
      ALETHIO_ORIGINS: url,
      ALETHIO_BOOTSTRAP_CODES: codes,
      ALETHIO_CP_ID: cp,
      ALETHIO_CP_INDEX: String(index),
      ALETHIO_CP_URL: url,
      ALETHIO_REPL_SECRET: SECRET,
      ALETHIO_REPL_TICK_MS: "200",
      ...extra,
    };
    return { port, url, env, wd: await startWorkerd({ data, port, env, quiet: true, config }) };
  });
  const d: Deployment = {
    cp,
    index,
    port,
    url,
    data,
    env,
    codes: { node: node.code, device: device.code },
    wd,
    async restart(signal = "SIGTERM") {
      await d.wd.kill(signal);
      d.wd = await startWorkerd({ data, port, env: d.env, quiet: true, config });
    },
    async stop() {
      await d.wd.kill("SIGKILL");
      rmSync(data, { recursive: true, force: true });
    },
  };
  return d;
}

export async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: text };
  }
}

/** Calls a DO's public method directly; `error` holds what it threw. */
export async function call(d: Deployment, cls: string, name: string, method: string, args: unknown[] = []): Promise<{ result: any; error: string | null }> {
  return (await post(`${d.url}/__test/call`, { cls, name, method, args })).body;
}

/** `POST /repl/:class/:name/<op>` with the replication secret. */
export async function repl(d: Deployment, cls: string, name: string, op: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  return post(`${d.url}/repl/${cls}/${encodeURIComponent(name)}/${op}`, body, { authorization: `Bearer ${SECRET}` });
}

/** The SQLite file of the DO `name` of `cls` on `d`: workerd names it by the id's hash, so match by content. */
export function sqliteFiles(d: Deployment, cls: string): string[] {
  const dir = join(d.data, `control-plane-${cls}`);
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

export function readDb(file: string): DatabaseSync {
  return new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The replication set every test object belongs to unless a test names another. */
export const TEST_SET = `set_${"0".repeat(25)}1`;
/** A set some earlier setup minted: its peers reuse the same deployment ids and indexes. */
export const OTHER_SET = `set_${"0".repeat(25)}2`;

/** The deployment set every test object is attached with: `primary` first, the next one sync. */
export function conf(name: string, ds: Deployment[], o: { primary?: string; userEpoch?: number; sync?: string; unreachable?: [string, string][]; set?: string } = {}) {
  const members = ds.map((d) => ({ cp: d.cp, index: d.index, url: d.url, sync: d.cp === (o.sync ?? ds[1]?.cp) }));
  const links = [];
  for (const f of ds) for (const t of ds) if (f !== t && !(o.unreachable ?? []).some(([a, b]) => a === f.cp && b === t.cp)) links.push({ from: f.cp, to: t.cp, url: t.url, checked_at: new Date().toISOString() });
  return { name, set: o.set ?? TEST_SET, primary: o.primary ?? ds[0]!.cp, userEpoch: o.userEpoch ?? 16 + ds[0]!.index, members, links };
}

/** Attaches `name` of `cls` on every deployment (UserDO's sweep does this in R4). */
export async function attach(ds: Deployment[], cls: string, name: string, o: Parameters<typeof conf>[2] = {}): Promise<void> {
  for (const d of ds) {
    const r = await call(d, cls, name, "replRpc", ["attach", { name, body: conf(name, ds, o) }]);
    if (r.error) throw new Error(`attach on ${d.cp}: ${r.error}`);
  }
}

export async function role(d: Deployment, cls: string, name: string): Promise<{ role: string; epoch: number; primary: string | null; tip: { seq: number; epoch: number; sha: string } }> {
  return (await repl(d, cls, name, "role")).body;
}

export async function until<T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Waits until every deployment holds the same tip for `name`, then returns it. */
export async function converged(ds: Deployment[], cls: string, name: string, ms = 30_000): Promise<{ seq: number; sha: string }> {
  let last: unknown[] = [];
  try {
    return await until(`${cls} ${name} to converge`, async () => {
      const tips = await Promise.all(ds.map((d) => role(d, cls, name)));
      last = tips.map((t, i) => `${ds[i]!.cp}:${t.role}@${t.epoch}/${t.tip.seq}`);
      return tips.every((t) => t.tip.sha === tips[0]!.tip.sha) ? tips[0]!.tip : null;
    }, ms);
  } catch (e) {
    throw new Error(`${(e as Error).message}: ${last.join(" ")}`);
  }
}

export async function digests(d: Deployment, cls: string, name: string): Promise<{ tip: { seq: number; sha: string }; tables: { table: string; rows: number; sha: string }[] }> {
  return (await repl(d, cls, name, "digest")).body;
}

export const NODE = "node:00000000000000000000000001";

export async function device(d: Deployment): Promise<string> {
  const r = await fetch(`${d.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: d.url }, body: JSON.stringify({ code: d.codes.device, kind: "device", name: "phone" }) });
  assert.equal(r.status, 200, await r.clone().text());
  return r.headers.get("set-cookie")!.split(";")[0]!;
}

export async function api(d: Deployment, cookie: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(`${d.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie, origin: d.url, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: text };
  }
}

/** A session object registered in UserDO the way createSession registers one. */
export async function session(d: Deployment, id: string): Promise<void> {
  const name = `session:${id}`;
  const init = { session: name, device: "device:00000000000000000000000001", prompt: "hi", node: NODE, harness: "claude-code", model: "deepseek-flash", effort: null, created_at: new Date().toISOString(), repo: { provider: "node_local", node: NODE, name: "scratch" } };
  assert.equal((await call(d, "SessionDO", name, "init", [init])).error, null);
  const reg = await call(d, "UserDO", "user:default", "__sql", [[`INSERT INTO objects VALUES ('${name}', 'SessionDO', '${new Date().toISOString()}') ON CONFLICT(name) DO NOTHING`], null, false]);
  assert.equal(reg.error, null);
}

export async function lagZero(d: Deployment, cookie: string, ms = 40_000) {
  return until("status lag 0", async () => {
    const s = (await api(d, cookie, "/api/replication")).body;
    return s.deployments?.length > 1 && s.deployments.every((x: { lag_entries: number }) => x.lag_entries === 0) ? s : null;
  }, ms);
}
