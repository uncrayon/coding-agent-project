// The replication routes (§1.4, §1.5): `/repl/_/hello`, `/repl/:class/:name/<op>` and
// `/admin/wipe`, all behind the shared replication secret. Every object op is handed to the
// object's `replRpc`; `resend` calls the object's own public method, as a client would.
import type { CpId, HelloReply, HelloRequest, ReplClass, ResendCmd, ResendReply } from "@alethio/protocol";
import { createHash, timingSafeEqual } from "node:crypto";
import { config, type Env } from "../env.ts";
import { json } from "../util.ts";
import { resendArgs } from "./classes.ts";
import { httpNet } from "./outbound.ts";

/** What every replicated class exposes to the routes (the integration seam, docs/M4-PLAN.md §5 U3). */
export interface ReplTarget {
  replRpc(op: string, msg: { name: string; body: unknown }): Promise<unknown>;
}

const NAMESPACE: Record<ReplClass, keyof Env> = {
  UserDO: "USER",
  RegistryDO: "REGISTRY",
  SessionDO: "SESSION",
  SwarmDO: "SWARM",
  TaskBoardDO: "BOARD",
  TopicDO: "TOPIC",
  RepoDO: "REPO",
};
export const REPL_CLASSES = Object.keys(NAMESPACE) as ReplClass[];

export function stubOf(env: Env, cls: ReplClass, name: string): ReplTarget & Record<string, (...a: unknown[]) => Promise<unknown>> {
  const ns = env[NAMESPACE[cls]] as unknown as DurableObjectNamespace<unknown>;
  return ns.get(ns.idFromName(name)) as never;
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/** The bearer equals `ALETHIO_REPL_SECRET`, compared by SHA-256 in constant time. */
export function replAuthorized(req: Request, env: Env): boolean {
  const secret = config(env).replSecret;
  const bearer = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  return !!secret && !!bearer && timingSafeEqual(digest(secret), digest(bearer));
}

/** Schema versions this bundle runs, read from the deployment's UserDO (the only class every deployment has). */
async function hello(env: Env, req: HelloRequest): Promise<HelloReply> {
  const c = config(env);
  const self = c.cp!;
  const schema = (await stubOf(env, "UserDO", "user:default").replRpc("schema", { name: "user:default", body: {} })) as number;
  const net = httpNet(c.replSecret, c.outboundVia);
  const reached = [];
  for (const p of req.probe) {
    if (p.cp === self.id) continue;
    const r = await net.send(p.url, "/repl/_/hello", { probe: [] });
    if (r.status === 200 && (r.body as HelloReply).cp === p.cp) reached.push(p);
  }
  return {
    cp: self.id as CpId,
    index: self.index as HelloReply["index"],
    url: self.url,
    schema: { UserDO: schema },
    bundle_sha256: createHash("sha256").update(JSON.stringify({ UserDO: schema })).digest("hex"),
    reached,
  };
}

/** `resend` on the new primary: lands once, by the command's key, through the method's own RPC. */
/**
 * Refusals that mean the parked command's effect is already on the new primary under another
 * command: an approval decided the same way (by the phone again, or another device) is present.
 */
const SAME_EFFECT: Record<string, (error: unknown, args: unknown[]) => boolean> = {
  "SessionDO.decide": (error, args) => {
    const e = error as { error?: string; decision?: { option_id?: string } } | null;
    return e?.error === "already_decided" && e.decision?.option_id === (args[1] as { option_id?: string } | undefined)?.option_id;
  },
};

async function resend(env: Env, cls: ReplClass, name: string, cmd: ResendCmd): Promise<ResendReply> {
  if ("resend" in cmd) {
    await userRpc(env, "reissue_add", { method: cmd.method, key: cmd.key });
    return { ok: false, reason: "not_resendable", detail: cmd.method };
  }
  const stub = stubOf(env, cls, name);
  const role = (await stub.replRpc("role", { name, body: {} })) as { role: string };
  if (role.role !== "primary") return { ok: false, reason: "not_primary", detail: role.role };
  const { present } = (await stub.replRpc("has_cmd", { name, body: { cmd } })) as { present: boolean };
  if (present) return { ok: true, outcome: "already_present" };
  const args = resendArgs(cls, cmd.method, cmd.args);
  if (!args) return { ok: false, reason: "rejected", detail: `no resend adapter for ${cls}.${cmd.method}` };
  try {
    // A stub's method is itself an RPC proxy: call it on the stub, never through `.apply`.
    const out = (await stub[cmd.method]!(...args)) as { error?: unknown; status?: number } | null;
    if (out && typeof out === "object" && "error" in out && "status" in out) {
      if (SAME_EFFECT[`${cls}.${cmd.method}`]?.(out.error, args)) return { ok: true, outcome: "already_present" };
      return { ok: false, reason: "rejected", detail: JSON.stringify(out.error).slice(0, 200) };
    }
    return { ok: true, outcome: "applied" };
  } catch (e) {
    return { ok: false, reason: "rejected", detail: String((e as Error).message ?? e).slice(0, 200) };
  }
}

const OBJECT_OPS = new Set(["ship", "pull", "snapshot", "import", "digest", "role", "assume", "release", "state"]);

type Failed = { status: number; error: Record<string, unknown> };
const reply = (v: unknown): Response =>
  typeof v === "object" && v !== null && "status" in v && "error" in v && typeof (v as Failed).status === "number" ? json((v as Failed).error, (v as Failed).status) : json(v);
const user = (env: Env) => stubOf(env, "UserDO", "user:default");
const userRpc = (env: Env, op: string, body: unknown = {}) => user(env).replRpc(op, { name: "user:default", body });

/** `/admin/wipe`: one step of deleting every registered object's storage; 404 unless now < ALETHIO_WIPE_UNTIL. */
async function wipe_(env: Env): Promise<Response> {
  const until = config(env).wipeUntil;
  if (until === null || Date.now() >= until) return json({ error: "not_found" }, 404);
  const step = (await userRpc(env, "wipe_step")) as { wiped: number; done: boolean };
  if (step.done) await userRpc(env, "wipe");
  return json(step);
}

function cookieOf(req: Request): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === "alethio_device") return v.join("=");
  }
  return null;
}

/** `/api/replication*` (§1.5) for an authenticated device; index.ts calls this once it routes them. */
export async function replicationApi(req: Request, env: Env, path: string): Promise<Response> {
  const body = req.method === "POST" ? ((await req.json().catch(() => null)) as Record<string, unknown> | null) : {};
  if (body === null) return json({ error: "bad_request" }, 400);
  const route = `${req.method} ${path}`;
  switch (route) {
    case "GET /api/replication":
      return reply(await userRpc(env, "status"));
    case "GET /api/replication/objects":
      return reply(await userRpc(env, "objects"));
    case "POST /api/replication/deployments":
      if (typeof body.url !== "string") return json({ error: "bad_request" }, 400);
      return reply(await userRpc(env, "replicate", { url: body.url, sync: typeof body.sync === "boolean" ? body.sync : null }));
    case "POST /api/replication/sync":
      return reply(await userRpc(env, "sync", { cp: body.cp }));
    case "POST /api/replication/handoff":
      return reply(await userRpc(env, "handoff_all", { to: body.to }));
    case "POST /api/replication/cancel":
      return reply(await userRpc(env, "cancel_all"));
    case "POST /api/replication/force":
      if (typeof body.acknowledge_lag !== "number") return json({ error: "bad_request" }, 400);
      return reply(await userRpc(env, "force_all", { acknowledge_lag: body.acknowledge_lag }));
    default:
      return json({ error: "not_found" }, 404);
  }
}

/** Answers `/repl/*` and `/admin/wipe`; null for any other path. */
export async function replRoute(req: Request, env: Env): Promise<Response | null> {
  const url = new URL(req.url);
  if (url.pathname === "/api/replication" || url.pathname.startsWith("/api/replication/")) {
    if (!config(env).cp) return json({ error: "not_found" }, 404);
    const raw = cookieOf(req);
    const who = raw ? await user(env).replRpc("whoami", { name: "user:default", body: { sha: createHash("sha256").update(raw).digest("hex") } }) : null;
    if (!who) return json({ error: "unauthorized" }, 401);
    return replicationApi(req, env, url.pathname);
  }
  const m = url.pathname.match(/^\/repl\/(?:(_)\/hello|([A-Za-z]+)\/([^/]+)\/([a-z_]+))$/);
  const wipe = url.pathname === "/admin/wipe";
  if (!m && !wipe) return null;
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  if (!config(env).cp) return json({ error: "not_found" }, 404);
  if (!replAuthorized(req, env)) return json({ error: "unauthorized" }, 401);
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  if (wipe) return wipe_(env);
  if (m![1]) return json(await hello(env, (body ?? { probe: [] }) as HelloRequest));
  const cls = m![2] as ReplClass;
  const name = decodeURIComponent(m![3]!);
  const op = m![4]!;
  if (!REPL_CLASSES.includes(cls)) return json({ error: "not_found" }, 404);
  if (op === "objects" && cls === "UserDO") return json(await stubOf(env, cls, name).replRpc("objects", { name, body }));
  if (op === "join" && cls === "UserDO") return json(await stubOf(env, cls, name).replRpc("join", { name, body }));
  if (op === "resend") {
    const cmd = (body as { cmd?: unknown } | null)?.cmd;
    if (typeof cmd !== "object" || cmd === null || typeof (cmd as ResendCmd).method !== "string" || typeof (cmd as ResendCmd).key !== "string") return json({ error: "bad_request" }, 400);
    return json(await resend(env, cls, name, cmd as ResendCmd));
  }
  if (!OBJECT_OPS.has(op)) return json({ error: "not_found" }, 404);
  return json(await stubOf(env, cls, name).replRpc(op, { name, body }));
}
