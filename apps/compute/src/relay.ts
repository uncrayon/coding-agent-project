// The relay's pure parts (docs/CLOUDFLARE-COMPUTE.md): names, limits, the bearer check and the
// key injection. A Worker module may export only handlers, so these live apart from worker.ts.
import { same } from "./frames.ts";

export interface Env {
  BRIDGE: DurableObjectNamespace;
  MACHINE: DurableObjectNamespace;
  /** Bearer of the bridge and of every `/machine/...` call; set by setup, never logged. */
  RELAY_SECRET: string;
  /** `NODE_<n>`: machine n's node id and token as `<node id> <token>`. */
  [machine: `NODE_${number}`]: string | undefined;
  /** `KEY_<provider>`: a model key the user sent; injected on egress, never seen by the container. */
  [key: `KEY_${string}`]: string | undefined;
  /**
   * Hermetic tests only (`scripts/e2e/cloudflare-relay.mjs`, local workerd): the control plane's
   * host name as the test's node dials it, and machines without a container. Setup never sets them.
   */
  TEST_CP_HOST?: string;
  TEST_NO_CONTAINER?: string;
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

export const bearer = (req: Request) => req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
export const authorized = (req: Request, env: Env) => typeof env.RELAY_SECRET === "string" && env.RELAY_SECRET.length >= 32 && same(bearer(req), env.RELAY_SECRET);
export const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function machineOf(path: string): { n: number; action: "start" | "stop" | "renew" | "status" } | null {
  const m = /^\/machine\/([1-9])\/(start|stop|renew|status)$/.exec(path);
  if (!m) return null;
  const n = Number(m[1]);
  return n <= MAX_MACHINES ? { n, action: m[2] as "start" | "stop" | "renew" | "status" } : null;
}

/** A copy of `req` whose credential header carries `key`; a request with none gets no key. */
export function injectKey(req: Request, key: string): Request {
  const headers = new Headers(req.headers);
  if (headers.has("x-api-key")) headers.set("x-api-key", key);
  if (headers.has("authorization")) headers.set("authorization", `Bearer ${key}`);
  return new Request(req, { headers });
}

/** A code `close()` accepts: 1000 or 3000..4999; anything else is 1011. */
export const closeCode = (code: number) => (code === 1000 || (code >= 3000 && code <= 4999) ? code : 1011);
