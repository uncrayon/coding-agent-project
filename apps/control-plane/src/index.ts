import { parseApi, REGISTRY_KINDS, type ApiBody, type ApiError, type DeviceId, type NodeId, type RegistryItem, type RegistryVersion, type ReplicationStatus, type SessionId } from "@alethio/protocol";
import { ASSETS, CSP } from "alethio:web-assets";
import { board, config, node, registry, session, swarm, user, type Env } from "./env.ts";
import { CLOSE } from "./node-do.ts";
import { MAX_SNAPSHOT_BYTES } from "./registry-do.ts";
import { claimRequest, codesRequest, sourceOf } from "./pairing.ts";
import { a2aRoute } from "./a2a.ts";
import { ACT, APPROVE, DEFAULT_SETTINGS, GRANT, isDevice, permissionsOf, READ, SETTINGS, type Auth, type Ctx, type DeviceKind, type Permission, type Route } from "./scope.ts";
import { check, claims, COOKIE_TTL_S, mint, TICKET_TTL_S } from "./links.ts";
import { WEBHOOK_MAX_BYTES } from "./sources.ts";
import { closedSocket, fail, failure, json, sha256Hex, STREAM_CLOSE, type Failure } from "./util.ts";
import { REPO_ROUTES } from "./git/routes.ts";
import { replicationApi, replRoute, stubOf } from "./repl/routes.ts";
import { TaskBoardDO as TaskBoardDOBase } from "./board-do.ts";
import { RegistryDO as RegistryDOBase } from "./registry-do.ts";
import { RepoDO as RepoDOBase } from "./repo-do.ts";
import { SessionDO as SessionDOBase } from "./session-do.ts";
import { SwarmDO as SwarmDOBase } from "./swarm-do.ts";
import { TopicDO as TopicDOBase } from "./topic-do.ts";
import { UserDO as UserDOBase } from "./user-do.ts";

export { NodeDO } from "./node-do.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the mixin rule needs any[]
type Ctor = abstract new (...a: any[]) => object;
/** Every replicated class answers `/repl/*` through `replRpc` (the seam of docs/M4-PLAN.md §5 U3). */
function seam<C extends Ctor>(C: C): C {
  if ("replRpc" in C.prototype) return C;
  abstract class Seamed extends C {
    replRpc(op: string, msg: unknown): Promise<unknown> {
      return (this as unknown as { repl: { rpc(op: string, body: unknown): Promise<unknown> } }).repl.rpc(op, msg);
    }
  }
  return Seamed;
}
export const UserDO = seam(UserDOBase);
export const RegistryDO = seam(RegistryDOBase);
export const SessionDO = seam(SessionDOBase);
export const SwarmDO = seam(SwarmDOBase);
export const TaskBoardDO = seam(TaskBoardDOBase);
export const TopicDO = seam(TopicDOBase);
export const RepoDO = seam(RepoDOBase);

const COOKIE = "alethio_device";
const COOKIE_MAX_AGE_S = 400 * 24 * 3600;
const ULID = "([0-7][0-9A-HJKMNP-TV-Z]{25})";
const MESSAGE_BODY_MAX_BYTES = 1 << 20;


const RESERVED_SERVERS = ["agents", "board", "topic", "a2a"] as const;
const isFailure = (v: object): v is Failure => "error" in v && "status" in v;
const reply = (v: object) => (isFailure(v) ? failure(v) : json(v));
const sessionOf = (c: Ctx) => session(c.env, `session:${c.params[0]}`);

async function body<K extends ApiBody>(c: Ctx, name: K) {
  const parsed = parseApi(name, await c.req.text());
  return parsed.ok ? parsed.value : null;
}

const replication = async (c: Ctx) => (config(c.env).cp ? replicationApi(c.req, c.env, c.url.pathname) : notFound());
const badRequest = () => failure(fail(400, { error: "bad_request" }));
const notFound = () => failure(fail(404, { error: "not_found" }));

/** A PUT body as a registry item for `kind`/`name`, or the 400/413 the route answers. */
function registryItem(text: string, kind: string, name: string): RegistryItem | Response {
  if (new TextEncoder().encode(text).length > MAX_SNAPSHOT_BYTES) return failure(fail(413, { error: "too_large" }));
  const parsed = parseApi("registry_item", text);
  if (!parsed.ok) return failure(fail(400, { error: "bad_item", message: parsed.message }));
  const item = parsed.value;
  if (item.kind !== kind || item.name !== name) return failure(fail(400, { error: "bad_item", message: `body is ${item.kind}/${item.name}, path is ${kind}/${name}` }));
  if (item.kind === "tool_policy" && item.rules.some((r) => r.verdict === "ask")) return failure(fail(400, { error: "unsupported_verdict" }));
  if (item.kind === "mcp_server" && (RESERVED_SERVERS as readonly string[]).includes(item.name)) return failure(fail(400, { error: "bad_item", message: `${item.name} is a native server name` }));
  if (item.kind === "skill" && item.name === "alethio-coordination") return failure(fail(400, { error: "bad_item", message: "alethio-coordination is the generated primer's name" }));
  return item;
}

function decoded(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

const isKind = (k: string): k is RegistryItem["kind"] => (REGISTRY_KINDS as readonly string[]).includes(k);

function upgrade(req: Request): boolean {
  return req.headers.get("upgrade")?.toLowerCase() === "websocket";
}

/** Every entry point. `route()` dispatches through this table alone; assets are the only fallback. */
export const ROUTES: Route[] = [
  ["GET", /^\/healthz$/, "none", false, async () => new Response("ok")],
  // Replication and wipe check the replication secret, A2A its bearer token; each answers its own methods.
  ["*", /^\/repl\/(?:_\/hello|[A-Za-z]+\/[^/]+\/[a-z_]+)$/, "self", false, async (c) => (await replRoute(c.req, c.env))!],
  ["*", /^\/admin\/wipe$/, "self", false, async (c) => (await replRoute(c.req, c.env))!],
  ["*", /^\/a2a\/([a-z][a-z0-9-]{0,31})(\/\.well-known\/agent-card\.json)?\/?$/, "self", false, async (c) => a2aRoute(c.req, c.env, c.params[0]!, Boolean(c.params[1]))],

  ...REPO_ROUTES,
  [
    "POST",
    /^\/hooks\/github\/([a-z][a-z0-9-]{0,31})$/,
    "none",
    true,
    async (c) => {
      if (Number(c.req.headers.get("content-length") ?? 0) > WEBHOOK_MAX_BYTES) return failure(fail(413, { error: "too_large" }));
      const raw = new Uint8Array(await c.req.arrayBuffer());
      if (raw.length > WEBHOOK_MAX_BYTES) return failure(fail(413, { error: "too_large" }));
      const h = { event: c.req.headers.get("x-github-event"), delivery: c.req.headers.get("x-github-delivery"), signature: c.req.headers.get("x-hub-signature-256") };
      const out = await user(c.env).ingestWebhook(c.params[0]!, h, raw);
      return isFailure(out) ? failure(out) : json(out, 202);
    },
  ],
  [
    "POST",
    /^\/api\/sources\/([a-z][a-z0-9-]{0,31})\/secret$/,
    GRANT,
    true,
    async (c) => reply(await user(c.env).mintSourceSecret(c.params[0]!)),
  ],
  ["GET", /^\/api\/work-items$/, READ, false, async (c) => json(await user(c.env).listWorkItems())],
  ["POST", /^\/api\/work-items\/(wi_[0-7][0-9A-HJKMNP-TV-Z]{25})\/dismiss$/, ACT, true, async (c) => reply(await user(c.env).dismissWorkItem({ id: c.params[0]! }))],
  [
    "POST",
    /^\/api\/me\/links$/,
    GRANT,
    false,
    async (c) => {
      const req = await body(c, "me_links_request");
      if (!req) return badRequest();
      const key = config(c.env).sealKey;
      const member = await user(c.env).member(req.cp);
      if (!key || !member) return notFound();
      const t = claims(c.who, req.cp, TICKET_TTL_S);
      return json({ link: `${member.url.replace(/\/$/, "")}/#login=${await mint(key, "link", t)}`, expires_at: new Date(t.exp * 1000).toISOString() });
    },
  ],
  [
    "POST",
    /^\/api\/login$/,
    "none",
    false,
    async (c) => {
      if (!c.req.headers.get("origin")) return failure(fail(403, { error: "forbidden" }));
      const req = await body(c, "login_request");
      const cfg = config(c.env);
      if (!req || !cfg.sealKey || !cfg.cp) return badRequest();
      const t = await check(cfg.sealKey, "link", req.ticket, cfg.cp.id);
      if ("error" in t) return failure(fail(401, t));
      const u = user(c.env);
      if (!(await u.deviceLive(t.device))) return failure(fail(401, { error: "revoked" }));
      if (!(await u.useLoginNonce(t.nonce, t.exp * 1000))) return failure(fail(401, { error: "used" }));
      const value = await mint(cfg.sealKey, "cookie", claims(t.device, cfg.cp.id, COOKIE_TTL_S));
      return new Response(null, { status: 204, headers: { "set-cookie": cookieHeader(value, COOKIE_TTL_S, c.url) } });
    },
  ],
  // The replication API checks the role itself: force runs on the sync replica, hand-off on the primary.
  ["GET", /^\/api\/replication(\/objects)?$/, ACT, false, replication],
  // sync and cancel move nothing to a new place; a new deployment, a hand-off or a force can make another deployment primary.
  ["POST", /^\/api\/replication\/(sync|cancel)$/, ACT, false, replication],
  ["POST", /^\/api\/replication\/(deployments|handoff|force)$/, GRANT, false, replication],

  [
    "POST",
    /^\/api\/pair\/claim$/,
    "none",
    true,
    async (c) => {
      const req = claimRequest(await c.req.text());
      if (!req) return badRequest();
      const r = await user(c.env).claim(req.code, req.kind, req.name, sourceOf(c.req), req.ticket);
      if (!r.ok) return failure(r);
      if (r.kind === "node") return json({ node: r.id, token: r.token });
      return json({ device: r.id }, 200, { "set-cookie": cookieHeader(r.token, COOKIE_MAX_AGE_S, c.url) });
    },
  ],

  // The shell's question, on loopback only: workerd sets the listener header per socket, so a LAN client cannot forge it.
  ["GET", /^\/api\/pair\/state$/, "none", false, async (c) => (c.req.headers.get("x-alethio-listener") === "loopback" ? json(await user(c.env).pairState()) : notFound())],

  [
    "POST",
    /^\/api\/pair\/codes$/,
    GRANT,
    true,
    async (c) => {
      const req = codesRequest(await c.req.text());
      return req ? reply(await user(c.env).mintCode(c.who as DeviceId, req.kind)) : badRequest();
    },
  ],

  ["GET", /^\/api\/me$/, READ, false, async (c) => json(await user(c.env).me(c.who as DeviceId))],
  ["GET", /^\/api\/me\/settings$/, READ, false, async (c) => json(await user(c.env).settings())],
  [
    "PUT",
    /^\/api\/me\/settings$/,
    SETTINGS,
    true,
    async (c) => {
      const req = await body(c, "user_settings");
      return req ? reply(await user(c.env).putSettings(req)) : badRequest();
    },
  ],
  // Revoking oneself only lowers the caller's own power, so reading is enough.
  [
    "POST",
    /^\/api\/me\/revoke$/,
    READ,
    true,
    async (c) => {
      const r = await user(c.env).revokeSelf(c.who as DeviceId);
      return isFailure(r) ? failure(r) : new Response(null, { status: 204 });
    },
  ],

  ["GET", /^\/api\/nodes$/, READ, false, async (c) => json(await user(c.env).nodeViews())],

  // Removing only lowers power, like Stop.
  [
    "DELETE",
    new RegExp(`^/api/nodes/${ULID}$`),
    ACT,
    true,
    async (c) => {
      const r = await user(c.env).removeNode(`node:${c.params[0]}` as NodeId);
      return isFailure(r) ? failure(r) : new Response(null, { status: 204 });
    },
  ],

  // M5.2: sign out of a plan login on a machine, or ask it to Check. Sign-in has no route: it runs on the machine.
  [
    "POST",
    new RegExp(`^/api/nodes/${ULID}/login$`),
    ACT,
    false,
    async (c) => {
      const req = await body(c, "set_login_request");
      return req ? reply(await user(c.env).setLogin(`node:${c.params[0]}` as NodeId, req)) : badRequest();
    },
  ],

  ["GET", /^\/api\/sessions$/, READ, false, async (c) => json(await user(c.env).listSessions())],

  [
    "POST",
    /^\/api\/sessions$/,
    ACT,
    true,
    async (c) => {
      const text = await c.req.text();
      const req = parseApi("create_session_request", text);
      return req.ok ? reply(await user(c.env).createSession(c.who as DeviceId, req.value)) : badRequest();
    },
  ],

  [
    "GET",
    new RegExp(`^/api/sessions/${ULID}/events$`),
    READ,
    false,
    async (c) => {
      const after = Number(c.url.searchParams.get("after") ?? 0);
      const limit = Number(c.url.searchParams.get("limit") ?? 1000);
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit)) return badRequest();
      const page = await sessionOf(c).page(after, limit);
      return page ? json(page) : failure(fail(404, { error: "not_found" }));
    },
  ],

  [
    "GET",
    new RegExp(`^/api/sessions/${ULID}/events/by-eid/(.+)$`),
    READ,
    false,
    async (c) => {
      const seq = await sessionOf(c).seqByEid(decodeURIComponent(c.params[1]!));
      return seq === null ? failure(fail(404, { error: "not_found" })) : json({ seq });
    },
  ],

  [
    "GET",
    new RegExp(`^/api/sessions/${ULID}/stream$`),
    READ,
    false,
    async (c) => {
      if (!upgrade(c.req)) return new Response("expected a WebSocket upgrade", { status: 426 });
      const inner = new Request(`http://session/stream${c.url.search}`, { headers: { upgrade: "websocket", "x-alethio-device": c.who } });
      return sessionOf(c).fetch(inner);
    },
  ],

  [
    "POST",
    new RegExp(`^/api/sessions/${ULID}/approvals$`),
    APPROVE,
    true,
    async (c) => {
      const req = await body(c, "decide_request");
      return req ? reply(await sessionOf(c).decide(c.who as DeviceId, req)) : badRequest();
    },
  ],

  [
    "POST",
    new RegExp(`^/api/sessions/${ULID}/cancel$`),
    ACT,
    true,
    async (c) => {
      const req = await body(c, "cancel_session_request");
      return req ? reply(await sessionOf(c).cancel(c.who as DeviceId, req.client_request_id)) : badRequest();
    },
  ],

  // A follow-up message of a conversation (docs/M5.1-PLAN.md §1.3). A body past this cannot hold a valid message even fully escaped.
  [
    "POST",
    new RegExp(`^/api/sessions/${ULID}/messages$`),
    ACT,
    true,
    async (c) => {
      if (Number(c.req.headers.get("content-length") ?? 0) > MESSAGE_BODY_MAX_BYTES) return failure(fail(413, { error: "too_large" }));
      const parsed = parseApi("send_message_request", await c.req.text());
      if (!parsed.ok) return parsed.code === "too_large" ? failure(fail(413, { error: "too_large" })) : badRequest();
      return reply(await sessionOf(c).message(c.who as DeviceId, parsed.value));
    },
  ],

  [
    "GET",
    new RegExp(`^/api/trees/${ULID}$`),
    READ,
    false,
    async (c) => {
      const view = await swarm(c.env, `session:${c.params[0]}`).view();
      return view ? json(view) : notFound();
    },
  ],

  [
    "GET",
    new RegExp(`^/api/trees/${ULID}/board$`),
    READ,
    false,
    async (c) => {
      const root = `session:${c.params[0]}`;
      if (!(await swarm(c.env, root).view())) return notFound();
      return json(await board(c.env, root).view());
    },
  ],

  [
    "POST",
    new RegExp(`^/api/trees/${ULID}/kill$`),
    ACT,
    true,
    async (c) => {
      let req: { agent?: unknown; client_request_id?: unknown };
      try {
        req = JSON.parse(await c.req.text());
      } catch {
        return badRequest();
      }
      if (typeof req.agent !== "string" || !/^[a-z][a-z0-9-]{0,23}$/.test(req.agent) || typeof req.client_request_id !== "string") return badRequest();
      const tree = swarm(c.env, `session:${c.params[0]}`);
      if (!(await tree.view())) return notFound();
      const subtree = await tree.kill(req.agent, "killed", { kind: "user", device: c.who as DeviceId });
      return json({ subtree });
    },
  ],

  [
    "POST",
    /^\/api\/a2a\/endpoints\/([a-z][a-z0-9-]{0,31})\/tokens$/,
    GRANT,
    true,
    async (c) => {
      const snap = (await registry(c.env).snapshot())!;
      if (!snap.items.some((i) => i.kind === "a2a_endpoint" && i.name === c.params[0])) return notFound();
      return json(await user(c.env).mintA2aToken(c.params[0]!));
    },
  ],

  ["DELETE", /^\/api\/a2a\/endpoints\/([a-z][a-z0-9-]{0,31})\/tokens$/, GRANT, true, async (c) => json(await user(c.env).revokeA2aTokens(c.params[0]!))],

  ["GET", /^\/api\/registry$/, READ, false, async (c) => json(await registry(c.env).snapshot())],

  [
    "GET",
    /^\/api\/registry\/versions\/(\d{1,15})$/,
    READ,
    false,
    async (c) => {
      const snap = await registry(c.env).snapshot(Number(c.params[0]) as RegistryVersion);
      return snap ? json(snap) : notFound();
    },
  ],

  [
    "PUT",
    /^\/api\/registry\/items\/([^/]+)\/([^/]+)$/,
    GRANT,
    true,
    async (c) => {
      const name = decoded(c.params[1]!);
      if (name === null) return failure(fail(400, { error: "bad_item", message: "path name is not valid percent-encoding" }));
      const item = registryItem(await c.req.text(), c.params[0]!, name);
      return item instanceof Response ? item : reply(await registry(c.env).put(item, c.who as DeviceId));
    },
  ],

  [
    "DELETE",
    /^\/api\/registry\/items\/([^/]+)\/([^/]+)$/,
    GRANT,
    true,
    async (c) => {
      const kind = c.params[0]!;
      const name = decoded(c.params[1]!);
      return isKind(kind) && name !== null ? reply(await registry(c.env).remove(kind, name, c.who as DeviceId)) : notFound();
    },
  ],

  [
    "GET",
    /^\/node\/connect$/,
    "node",
    false,
    async (c) => {
      const role = await user(c.env).replRole();
      if (role === "replica" && (await stubOf(c.env, "UserDO", "user:default").replRpc("handoff_target", { name: "user:default", body: {} })) === true) return notYetSocket();
      if (role !== "primary") return movedSocket(c.env, role);
      const inner = new Request("http://node/connect", { headers: { upgrade: "websocket", "x-alethio-node": c.who } });
      return node(c.env, c.who as NodeId).fetch(inner);
    },
  ],
];

/**
 * A node link to a deployment that is not the primary (§1.10): accepted, told where the primary is
 * with `moved`, and closed 4409. While the deployment drains in a hand-off, `to` is the target.
 */
async function movedSocket(env: Env, role: string): Promise<Response> {
  const status = (await stubOf(env, "UserDO", "user:default").replRpc("status", { name: "user:default", body: {} })) as ReplicationStatus | null;
  const to = (role === "draining" ? status?.handoff?.to : status?.primary?.cp) ?? null;
  const url = status?.deployments.find((d) => d.cp.cp === to)?.cp.url ?? (status?.primary?.cp === to ? status?.primary?.url : undefined);
  const pair = new WebSocketPair();
  pair[1].accept();
  if (to) pair[1].send(JSON.stringify({ t: "moved", to, reason: role === "draining" ? "handoff" : "replica", ...(url ? { url } : {}) }));
  pair[1].close(CLOSE.moved, to ? `moved to ${to}` : "not the primary");
  return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
}

/** The target of a hand-off in progress, before it assumes: the node retries here (4503 `not_yet`) instead of bouncing back. */
function notYetSocket(): Response {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(CLOSE.notYet, "not_yet");
  return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
}

/** `Secure` only over HTTPS: WebKit drops a `Secure` cookie an `http://` page sets, even on loopback (docs/M5-P0.md §4). */
export function cookieHeader(value: string, maxAge: number, url: URL): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`;
}

function cookie(req: Request): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return null;
}

/**
 * Cookie-authenticated writes and the stream need an allowed Origin; any other request with an
 * Origin must match too. `self` routes are called by servers and A2A clients, never by the PWA.
 */
function originAllowed(req: Request, auth: Auth, env: Env): boolean {
  if (auth === "self") return true;
  const origin = req.headers.get("origin");
  const guarded = isDevice(auth) && (req.method !== "GET" || upgrade(req));
  if (origin === null) return !guarded;
  return config(env).origins.has(origin);
}

interface Caller {
  id: string;
  kind: DeviceKind | null;
  permissions: Permission[];
}

/**
 * Who is calling and, for a device, its kind and permissions, from one UserDO call; null when the
 * credential is missing or bad. A device route reads only the cookie and a node route only the
 * bearer token, so no other kind of secret authenticates as a device.
 */
async function authenticate(req: Request, auth: Auth, env: Env): Promise<Caller | null> {
  if (auth === "none" || auth === "self") return { id: "", kind: null, permissions: [] };
  const device = isDevice(auth);
  const raw = device ? cookie(req) : req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  if (!raw) return null;
  if (device && raw.includes(".")) {
    // The stateless cookie a login link set (M4 §1.11): signed, for this deployment, its device a live phone.
    const cfg = config(env);
    if (!cfg.sealKey || !cfg.cp) return null;
    const c = await check(cfg.sealKey, "cookie", raw, cfg.cp.id);
    return "error" in c || !(await user(env).deviceLive(c.device)) ? null : { id: c.device, kind: "device", permissions: permissionsOf("device", DEFAULT_SETTINGS) };
  }
  const found = await user(env).authenticate(await sha256Hex(raw), device ? "device" : "node");
  if (!found) return null;
  return device ? { id: found.id, kind: found.kind as DeviceKind, permissions: found.permissions } : { id: found.id, kind: null, permissions: [] };
}

/** Prefixes that are never assets: an unknown path under one is a plain 404. */
const NOT_ASSETS = ["/api/", "/node/", "/git/", "/repl/", "/a2a/"];

function asset(url: URL): Response | null {
  if (NOT_ASSETS.some((p) => url.pathname.startsWith(p))) return null;
  const hit = ASSETS[url.pathname] ?? (url.pathname.includes(".") ? undefined : ASSETS["/index.html"]);
  if (!hit) return null;
  return new Response(Uint8Array.from(atob(hit[1]), (ch) => ch.charCodeAt(0)), { headers: { "content-type": hit[0], ...(CSP ? { "content-security-policy": CSP } : {}) } });
}

/** Cloudflare's plan limits surface as exceptions from storage; name them instead of a bare 1101. */
const QUOTA = /Exceeded allowed (rows|requests)[^.]*|exceeded.*(free tier|daily limit)/i;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (e) {
      const quota = String((e as Error)?.message ?? e).match(QUOTA);
      if (quota) return json({ error: "quota_exceeded", detail: quota[0] }, 503);
      throw e;
    }
  },
};

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  let pathMatched = false;
  for (const [method, path, auth, writes, run] of ROUTES) {
    const m = url.pathname.match(path);
    if (!m) continue;
    pathMatched = true;
    if (method !== "*" && req.method !== method) continue;
    const stream = isDevice(auth) && upgrade(req);
    if (!originAllowed(req, auth, env)) return stream ? closedSocket(STREAM_CLOSE.forbidden, "origin not allowed") : failure(fail(403, { error: "forbidden" }));
    const who = await authenticate(req, auth, env);
    if (who === null) {
      if (stream) return closedSocket(STREAM_CLOSE.unauthorized, "no valid device cookie");
      return auth === "node" && upgrade(req) ? closedSocket(CLOSE.badToken, "bad or revoked token") : failure(fail(401, { error: "unauthorized" }));
    }
    // Before any body is read: a malformed body reaches its 400 only with the permission held.
    if (isDevice(auth) && !who.permissions.includes(auth.device)) {
      const why: ApiError = who.kind === "viewer" ? { error: "view_only" } : { error: "permission_denied", needs: auth.device };
      return stream ? closedSocket(STREAM_CLOSE.forbidden, why.error) : failure(fail(403, why));
    }
    if (writes) {
      const role = await user(env).replRole();
      if (role === "draining") return failure(fail(503, { error: "draining", retry_after_ms: 200 }));
      if (role !== "primary") return failure(fail(409, { error: "read_only", primary: null }));
    }
    return run({ req, env, url, params: m.slice(1), who: who.id, kind: who.kind, permissions: who.permissions });
  }
  if (pathMatched) return new Response("method not allowed", { status: 405 });
  if (req.method === "GET") return asset(url) ?? new Response("not found", { status: 404 });
  return new Response("not found", { status: 404 });
}
