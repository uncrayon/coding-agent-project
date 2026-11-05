import { parseApi, type ApiBody, type DeviceId, type NodeId, type NodeSummary, type SessionId } from "@alethio/protocol";
import { ASSETS } from "alethio:web-assets";
import { config, node, registry, session, user, type Env } from "./env.ts";
import { CLOSE } from "./node-do.ts";
import { effortOf, parseRegistryItem, REGISTRY_KINDS, ShapeError, type Effort, type RegistryItem, type RegistryKind } from "./pending-protocol.ts";
import { MAX_SNAPSHOT_BYTES } from "./registry-do.ts";
import { closedSocket, fail, failure, json, sha256Hex, STREAM_CLOSE, type Failure } from "./util.ts";

export { NodeDO } from "./node-do.ts";
export { RegistryDO } from "./registry-do.ts";
export { SessionDO } from "./session-do.ts";
export { UserDO } from "./user-do.ts";

const COOKIE = "alethio_device";
const COOKIE_MAX_AGE_S = 400 * 24 * 3600;
const ULID = "([0-7][0-9A-HJKMNP-TV-Z]{25})";

type Auth = "none" | "device" | "node";
interface Ctx {
  req: Request;
  env: Env;
  url: URL;
  params: string[];
  /** The authenticated device or node id; empty for `none`. */
  who: string;
}
type Route = [method: string, path: RegExp, auth: Auth, run: (c: Ctx) => Promise<Response>];

const isFailure = (v: object): v is Failure => "error" in v && "status" in v;
const reply = (v: object) => (isFailure(v) ? failure(v) : json(v));
const sessionOf = (c: Ctx) => session(c.env, `session:${c.params[0]}`);

async function body<K extends ApiBody>(c: Ctx, name: K) {
  const parsed = parseApi(name, await c.req.text());
  return parsed.ok ? parsed.value : null;
}

const badRequest = () => failure(fail(400, { error: "bad_request" }));
const notFound = () => failure(fail(404, { error: "not_found" }));

/** A PUT body as a registry item for `kind`/`name`, or the 400/413 the route answers. */
function registryItem(text: string, kind: string, name: string): RegistryItem | Response {
  if (new TextEncoder().encode(text).length > MAX_SNAPSHOT_BYTES) return failure(fail(413, { error: "too_large" }));
  let item: RegistryItem;
  try {
    item = parseRegistryItem(JSON.parse(text));
  } catch (e) {
    if (!(e instanceof ShapeError || e instanceof SyntaxError)) throw e;
    return failure(fail(400, { error: "bad_item", message: e.message }));
  }
  if (item.kind !== kind || item.name !== name) return failure(fail(400, { error: "bad_item", message: `body is ${item.kind}/${item.name}, path is ${kind}/${name}` }));
  if (item.kind === "tool_policy" && item.rules.some((r) => r.verdict === "ask")) return failure(fail(400, { error: "unsupported_verdict" }));
  return item;
}

function decoded(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

const isKind = (k: string): k is RegistryKind => (REGISTRY_KINDS as readonly string[]).includes(k);

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "[::1]" || host.startsWith("127.");
}

function upgrade(req: Request): boolean {
  return req.headers.get("upgrade")?.toLowerCase() === "websocket";
}

const ROUTES: Route[] = [
  ["GET", /^\/healthz$/, "none", async () => new Response("ok")],

  [
    "POST",
    /^\/api\/pair\/claim$/,
    "none",
    async (c) => {
      const req = await body(c, "pair_claim_request");
      if (!req) return badRequest();
      const r = await user(c.env).claim(req.code, req.kind, req.name);
      if (!r.ok) return failure(r);
      if (r.kind === "node") return json({ node: r.id, token: r.token });
      const secure = c.url.protocol === "https:" || isLoopback(c.url.hostname) ? "; Secure" : "";
      const cookie = `${COOKIE}=${r.token}; Path=/; Max-Age=${COOKIE_MAX_AGE_S}; HttpOnly; SameSite=Strict${secure}`;
      return json({ device: r.id }, 200, { "set-cookie": cookie });
    },
  ],

  [
    "POST",
    /^\/api\/pair\/codes$/,
    "device",
    async (c) => {
      const req = await body(c, "pair_codes_request");
      return req ? reply(await user(c.env).mintCode(c.who as DeviceId, req.kind)) : badRequest();
    },
  ],

  ["GET", /^\/api\/me$/, "device", async (c) => json(await user(c.env).me(c.who as DeviceId))],

  [
    "GET",
    /^\/api\/nodes$/,
    "device",
    async (c) => {
      const nodes = await user(c.env).listNodes();
      const summaries: NodeSummary[] = await Promise.all(
        nodes.map(async (n) => {
          const s = await node(c.env, n.node).status();
          return {
            node: n.node,
            name: n.name,
            online: s.online,
            last_seen: s.last_seen ?? n.last_seen,
            capabilities: s.capabilities ?? { os: "", harnesses: [], gateway: { models: [] } },
          };
        }),
      );
      return json(summaries);
    },
  ],

  ["GET", /^\/api\/sessions$/, "device", async (c) => json(await user(c.env).listSessions())],

  [
    "POST",
    /^\/api\/sessions$/,
    "device",
    async (c) => {
      const text = await c.req.text();
      const req = parseApi("create_session_request", text);
      let effort: Effort | null;
      try {
        effort = effortOf(JSON.parse(text));
      } catch {
        return badRequest();
      }
      return req.ok ? reply(await user(c.env).createSession(c.who as DeviceId, { ...req.value, effort })) : badRequest();
    },
  ],

  [
    "GET",
    new RegExp(`^/api/sessions/${ULID}/events$`),
    "device",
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
    "device",
    async (c) => {
      const seq = await sessionOf(c).seqByEid(decodeURIComponent(c.params[1]!));
      return seq === null ? failure(fail(404, { error: "not_found" })) : json({ seq });
    },
  ],

  [
    "GET",
    new RegExp(`^/api/sessions/${ULID}/stream$`),
    "device",
    async (c) => {
      if (!upgrade(c.req)) return new Response("expected a WebSocket upgrade", { status: 426 });
      const inner = new Request(`http://session/stream${c.url.search}`, { headers: { upgrade: "websocket", "x-alethio-device": c.who } });
      return sessionOf(c).fetch(inner);
    },
  ],

  [
    "POST",
    new RegExp(`^/api/sessions/${ULID}/approvals$`),
    "device",
    async (c) => {
      const req = await body(c, "decide_request");
      return req ? reply(await sessionOf(c).decide(c.who as DeviceId, req)) : badRequest();
    },
  ],

  [
    "POST",
    new RegExp(`^/api/sessions/${ULID}/cancel$`),
    "device",
    async (c) => {
      const req = await body(c, "cancel_session_request");
      return req ? reply(await sessionOf(c).cancel(c.who as DeviceId, req.client_request_id)) : badRequest();
    },
  ],

  ["GET", /^\/api\/registry$/, "device", async (c) => json(await registry(c.env).snapshot())],

  [
    "GET",
    /^\/api\/registry\/versions\/(\d{1,15})$/,
    "device",
    async (c) => {
      const snap = await registry(c.env).snapshot(Number(c.params[0]));
      return snap ? json(snap) : notFound();
    },
  ],

  [
    "PUT",
    /^\/api\/registry\/items\/([^/]+)\/([^/]+)$/,
    "device",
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
    "device",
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
    async (c) => {
      const inner = new Request("http://node/connect", { headers: { upgrade: "websocket", "x-alethio-node": c.who } });
      return node(c.env, c.who as NodeId).fetch(inner);
    },
  ],
];

function cookie(req: Request): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return null;
}

/** Cookie-authenticated writes and the stream need an allowed Origin; any other request with an Origin must match too. */
function originAllowed(req: Request, auth: Auth, env: Env): boolean {
  const origin = req.headers.get("origin");
  const guarded = auth === "device" && (req.method !== "GET" || upgrade(req));
  if (origin === null) return !guarded;
  return config(env).origins.has(origin);
}

async function authenticate(req: Request, auth: Auth, env: Env): Promise<string | null> {
  if (auth === "none") return "";
  const raw = auth === "device" ? cookie(req) : req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  if (!raw) return null;
  return user(env).authenticate(await sha256Hex(raw), auth);
}

function asset(url: URL): Response | null {
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/node/")) return null;
  const hit = ASSETS[url.pathname] ?? (url.pathname.includes(".") ? undefined : ASSETS["/index.html"]);
  if (!hit) return null;
  return new Response(Uint8Array.from(atob(hit[1]), (ch) => ch.charCodeAt(0)), { headers: { "content-type": hit[0] } });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    let pathMatched = false;
    for (const [method, path, auth, run] of ROUTES) {
      const m = url.pathname.match(path);
      if (!m) continue;
      pathMatched = true;
      if (req.method !== method) continue;
      const stream = auth === "device" && upgrade(req);
      if (!originAllowed(req, auth, env)) return stream ? closedSocket(STREAM_CLOSE.forbidden, "origin not allowed") : failure(fail(403, { error: "forbidden" }));
      const who = await authenticate(req, auth, env);
      if (who === null) {
        if (stream) return closedSocket(STREAM_CLOSE.unauthorized, "no valid device cookie");
        return auth === "node" && upgrade(req) ? closedSocket(CLOSE.badToken, "bad or revoked token") : failure(fail(401, { error: "unauthorized" }));
      }
      return run({ req, env, url, params: m.slice(1), who });
    }
    if (pathMatched) return new Response("method not allowed", { status: 405 });
    if (req.method === "GET") return asset(url) ?? new Response("not found", { status: 404 });
    return new Response("not found", { status: 404 });
  },
};
