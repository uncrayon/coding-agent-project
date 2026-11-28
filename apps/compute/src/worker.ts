// `alethio-compute`: the relay Worker in the user's own Cloudflare account
// (docs/CLOUDFLARE-COMPUTE.md). It runs Cloudflare machines (`NodeContainer`, one container each,
// running a real `alethio-node`) and carries their control plane traffic to the user's node over
// one outbound WebSocket (`BridgeDO`). It holds no control plane state.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { CHUNK, T, close, closeOf, decode, encode, forwardable, json, keptHeaders, parse, same, text, type Frame, type Head, type Open, type Status } from "./frames.ts";

export interface Env {
  BRIDGE: DurableObjectNamespace;
  MACHINE: DurableObjectNamespace;
  /** Bearer of the bridge and of every `/machine/...` call; set by setup, never logged. */
  RELAY_SECRET: string;
  /** `NODE_<n>`: machine n's node id and token as `<node id> <token>`. */
  [machine: `NODE_${number}`]: string | undefined;
  /** `KEY_<provider>`: a model key the user sent; injected on egress, never seen by the container. */
  [key: `KEY_${string}`]: string | undefined;
}

export const VERSION = "1";
/** The control plane, as the container sees it: an intercepted name that is not on the Internet. */
export const CP_HOST = "cp.alethio";
/** The provider hosts whose key the Worker adds (the node's `gateway-profile.json`). */
export const PROVIDER_HOSTS: Record<string, string> = { deepseek: "api.deepseek.com", openrouter: "openrouter.ai" };
export const PLACEHOLDER_KEY = "proxy-injected";
/** A machine whose bridge has not renewed it for this long stops (§5 guard 2). */
export const DEAD_MAN_MS = 10 * 60 * 1000;
export const MAX_MACHINES = 4;

const bearer = (req: Request) => req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
const authorized = (req: Request, env: Env) => typeof env.RELAY_SECRET === "string" && env.RELAY_SECRET.length >= 32 && same(bearer(req), env.RELAY_SECRET);
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function machineOf(path: string): { n: number; action: "start" | "stop" | "renew" | "status" } | null {
  const m = /^\/machine\/([1-9])\/(start|stop|renew|status)$/.exec(path);
  if (!m) return null;
  const n = Number(m[1]);
  return n <= MAX_MACHINES ? { n, action: m[2] as "start" | "stop" | "renew" | "status" } : null;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return reply(200, { ok: true, version: VERSION });
    if (!authorized(req, env)) return reply(401, { error: "unauthorized" });
    if (url.pathname === "/bridge") {
      if (req.headers.get("upgrade") !== "websocket") return reply(426, { error: "websocket_required" });
      return env.BRIDGE.get(env.BRIDGE.idFromName("bridge")).fetch(req);
    }
    const m = machineOf(url.pathname);
    if (m && req.method === (m.action === "status" ? "GET" : "POST")) {
      if (!env[`NODE_${m.n}`]) return reply(404, { error: "no_such_machine" });
      return env.MACHINE.get(env.MACHINE.idFromName(`machine-${m.n}`)).fetch(new Request(`https://machine/${m.n}/${m.action}`, { method: "POST" }));
    }
    return reply(404, { error: "not_found" });
  },
};

/** The container's `http://cp.alethio/...`: only the node routes, to the bridge. */
export class ToControlPlane extends WorkerEntrypoint<Env> {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const upgrade = req.headers.get("upgrade") === "websocket";
    if (url.hostname !== CP_HOST || !forwardable(url.pathname + url.search, upgrade)) return reply(403, { error: "not_a_node_route" });
    return this.env.BRIDGE.get(this.env.BRIDGE.idFromName("bridge")).fetch(req);
  }
}

/** HTTPS to a provider host: the placeholder key becomes the key the user sent (§3 Model keys). */
export class KeyInjector extends WorkerEntrypoint<Env> {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const provider = Object.entries(PROVIDER_HOSTS).find(([, host]) => host === url.hostname)?.[0];
    const key = provider ? this.env[`KEY_${provider}`] : undefined;
    if (!key) return reply(403, { error: "no_key_for_host" });
    return fetch(new Request(`https://${url.host}${url.pathname}${url.search}`, injectKey(req, key)));
  }
}

/** A copy of `req` whose credential header carries `key`; a request with none gets no key. */
export function injectKey(req: Request, key: string): Request {
  const headers = new Headers(req.headers);
  if (headers.has("x-api-key")) headers.set("x-api-key", key);
  if (headers.has("authorization")) headers.set("authorization", `Bearer ${key}`);
  return new Request(req, { headers });
}

interface Pending {
  status: (s: Status) => void;
  fail: (why: string) => void;
  body: ReadableStreamDefaultController<Uint8Array> | null;
}

/**
 * One per account: the bridge's socket and the streams it carries. Container sockets are
 * hibernatable and tagged `c:<id>`; an HTTP exchange lives only while its fetch runs.
 */
export class BridgeDO extends DurableObject<Env> {
  private next = 1;
  private pending = new Map<number, Pending>();

  private bridge(): CfWebSocket | null {
    return this.ctx.getWebSockets("bridge")[0] ?? null;
  }

  private id(): number {
    const tags = this.ctx.getWebSockets().flatMap((ws) => this.ctx.getTags(ws)).filter((t) => t.startsWith("c:")).map((t) => Number(t.slice(2)));
    this.next = Math.max(this.next, ...tags.map((t) => t + 1), ...[...this.pending.keys()].map((t) => t + 1));
    const id = this.next;
    this.next = id >= 0xfffffff0 ? 1 : id + 1;
    return id;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const upgrade = req.headers.get("upgrade") === "websocket";
    if (url.pathname === "/bridge" && url.hostname !== CP_HOST) {
      for (const old of this.ctx.getWebSockets("bridge")) old.close(4000, "replaced");
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], ["bridge"]);
      return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
    }
    const bridge = this.bridge();
    if (!bridge) return reply(503, { error: "bridge_offline" });
    const id = this.id();
    if (upgrade) {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], [`c:${id}`]);
      const open: Open = { path: url.pathname + url.search, authorization: req.headers.get("authorization") };
      bridge.send(json(T.WS_OPEN, id, open));
      return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
    }
    return this.http(bridge, id, req, url);
  }

  private async http(bridge: CfWebSocket, id: number, req: Request, url: URL): Promise<Response> {
    const head: Head = { method: req.method, path: url.pathname + url.search, headers: keptHeaders(req.headers) };
    const status = new Promise<Status>((resolve, reject) => this.pending.set(id, { status: resolve, fail: (why) => reject(new Error(why)), body: null }));
    bridge.send(json(T.HTTP_HEAD, id, head));
    if (req.body) {
      const reader = req.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let i = 0; i < value.length; i += CHUNK) bridge.send(encode(T.HTTP_BODY, id, value.subarray(i, i + CHUNK)));
      }
    }
    bridge.send(encode(T.HTTP_END, id));
    let s: Status;
    try {
      s = await status;
    } catch (e) {
      this.pending.delete(id);
      return reply(502, { error: "bridge", detail: String((e as Error).message).slice(0, 80) });
    }
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const p = this.pending.get(id);
        if (p) p.body = controller;
      },
    });
    return new Response(body, { status: s.status, headers: s.headers });
  }

  async webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): Promise<void> {
    const tag = this.ctx.getTags(ws)[0] ?? "";
    if (tag === "bridge") return this.fromBridge(message);
    const id = Number(tag.slice(2));
    const bridge = this.bridge();
    if (!bridge) return ws.close(1012, "bridge_offline");
    bridge.send(typeof message === "string" ? encode(T.WS_TEXT, id, message) : encode(T.WS_BINARY, id, new Uint8Array(message)));
  }

  private fromBridge(message: string | ArrayBuffer): void {
    if (typeof message === "string") return;
    const f = decode(message);
    if (!f) return;
    const c = () => this.ctx.getWebSockets(`c:${f.id}`)[0];
    switch (f.type) {
      case T.WS_TEXT:
        return c()?.send(text(f));
      case T.WS_BINARY:
        return c()?.send(f.payload.slice());
      case T.WS_CLOSE: {
        const { code, reason } = closeOf(f);
        return c()?.close(closeCode(code), reason);
      }
      case T.HTTP_STATUS:
        return this.pending.get(f.id)?.status(parse<Status>(f));
      case T.HTTP_BODY:
        return this.pending.get(f.id)?.body?.enqueue(f.payload.slice());
      case T.HTTP_END: {
        const p = this.pending.get(f.id);
        this.pending.delete(f.id);
        return p?.body?.close();
      }
      case T.HTTP_ABORT: {
        const p = this.pending.get(f.id);
        this.pending.delete(f.id);
        p?.fail(text(f));
        return p?.body?.error(new Error(text(f)));
      }
    }
  }

  async webSocketClose(ws: CfWebSocket, code: number, reason: string): Promise<void> {
    const tag = this.ctx.getTags(ws)[0] ?? "";
    if (tag === "bridge") {
      if (this.bridge()) return;
      for (const c of this.ctx.getWebSockets()) if (c !== ws) c.close(1012, "bridge_offline");
      for (const [id, p] of this.pending) {
        this.pending.delete(id);
        p.fail("bridge_offline");
        p.body?.error(new Error("bridge_offline"));
      }
      return;
    }
    this.bridge()?.send(close(Number(tag.slice(2)), code, reason));
  }

  async webSocketError(ws: CfWebSocket): Promise<void> {
    await this.webSocketClose(ws, 1011, "error");
  }
}

/** A code `close()` accepts: 1000 or 3000..4999; anything else is 1011. */
export const closeCode = (code: number) => (code === 1000 || (code >= 3000 && code <= 4999) ? code : 1011);

/** One Cloudflare machine: its container runs `alethio-node serve` against `http://cp.alethio`. */
export class NodeContainer extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.container?.running) ctx.waitUntil(ctx.container.setInactivityTimeout(DEAD_MAN_MS));
  }

  async fetch(req: Request): Promise<Response> {
    const [, n, action] = new URL(req.url).pathname.split("/");
    const container = this.ctx.container;
    if (!container) return reply(500, { error: "no_container_binding" });
    switch (action) {
      case "start":
        return this.start(container, Number(n));
      case "renew":
        if (!container.running) return reply(409, { running: false });
        await container.setInactivityTimeout(DEAD_MAN_MS);
        return reply(200, { running: true });
      case "stop":
        if (container.running) await container.destroy("stopped by the bridge");
        return reply(200, { running: false });
      default:
        return reply(200, { running: container.running, last_exit: (await this.ctx.storage.get<string>("last_exit")) ?? null });
    }
  }

  private async start(container: CfContainer, n: number): Promise<Response> {
    if (container.running) {
      await container.setInactivityTimeout(DEAD_MAN_MS);
      return reply(200, { running: true, started: false });
    }
    const identity = this.env[`NODE_${n}`];
    const [node, token] = identity?.split(" ") ?? [];
    if (!node || !token) return reply(404, { error: "no_such_machine" });
    await container.interceptOutboundHttp(CP_HOST, this.ctx.exports.ToControlPlane!);
    const providers = Object.keys(PROVIDER_HOSTS).filter((p) => this.env[`KEY_${p}`]);
    for (const p of providers) await container.interceptOutboundHttps(PROVIDER_HOSTS[p]!, this.ctx.exports.KeyInjector!);
    container.start({
      enableInternet: true,
      env: { ALETHIO_NODE_ID: node, ALETHIO_NODE_TOKEN: token, ALETHIO_MACHINE_NAME: `Cloudflare ${n}`, ALETHIO_CP_URL: `http://${CP_HOST}`, ALETHIO_PROVIDERS: providers.join(",") },
    });
    await container.setInactivityTimeout(DEAD_MAN_MS);
    this.ctx.waitUntil(
      container.monitor().then(
        () => this.ctx.storage.put("last_exit", `exited ${new Date().toISOString()}`),
        (e: unknown) => this.ctx.storage.put("last_exit", `failed ${new Date().toISOString()}: ${String(e).slice(0, 200)}`),
      ),
    );
    return reply(200, { running: true, started: true, providers });
  }
}

export type { Frame };
