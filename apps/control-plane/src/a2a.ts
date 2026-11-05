// Inbound A2A (M3 §8.7): a registry `a2a_endpoint` publishes a profile as an A2A agent. The card
// and the JSON-RPC endpoint sit behind a bearer token per endpoint. Each accepted message starts a
// restricted root session on the endpoint's node; the communication validator screens it first.
// One URL speaks A2A v1.0 (SendMessage, GetTask, CancelTask) and v0.3 (message/send, tasks/get,
// tasks/cancel): the method families have disjoint names, and one table maps the shapes.
import type { RegistryItem, SessionId } from "@alethio/protocol";
import { registry, session, swarm, user, type Env } from "./env.ts";
import { INBOUND_LIMITS } from "./limits.ts";
import { ulid } from "./util.ts";
import { communication } from "./validate.ts";

type Endpoint = Extract<RegistryItem, { kind: "a2a_endpoint" }>;
type Profile = Extract<RegistryItem, { kind: "profile" }>;
type Family = "v1" | "v03";

const V1_STATES: Record<string, string> = {
  submitted: "TASK_STATE_SUBMITTED",
  working: "TASK_STATE_WORKING",
  completed: "TASK_STATE_COMPLETED",
  failed: "TASK_STATE_FAILED",
  canceled: "TASK_STATE_CANCELED",
  rejected: "TASK_STATE_REJECTED",
};

const METHODS: Record<string, { family: Family; op: "send" | "get" | "cancel" }> = {
  SendMessage: { family: "v1", op: "send" },
  GetTask: { family: "v1", op: "get" },
  CancelTask: { family: "v1", op: "cancel" },
  "message/send": { family: "v03", op: "send" },
  "tasks/get": { family: "v03", op: "get" },
  "tasks/cancel": { family: "v03", op: "cancel" },
};

const SEND_PER_MINUTE = 10;
export const A2A_INBOUND_PREFIX = "Message from an A2A client (an outside agent, not the user):";

const rpc = (id: unknown, body: object, status = 200) => new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, ...body }), { status, headers: { "content-type": "application/json" } });
const rpcError = (id: unknown, code: number, message: string, status = 200) => rpc(id, { error: { code, message } }, status);

function bearer(req: Request): string | null {
  return req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? null;
}

async function sha256(text: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function card(e: Endpoint, origin: string) {
  const url = `${origin}/a2a/${e.name}`;
  return {
    name: e.name,
    description: e.description,
    version: "1.0.0",
    supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: false, pushNotifications: false },
    securitySchemes: { bearer: { type: "http", scheme: "bearer", httpAuthSecurityScheme: { scheme: "Bearer" } } },
    security: [{ bearer: [] }],
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: e.skills.map((s) => ({ ...s, tags: [] })),
    url,
    protocolVersion: "0.3.0",
    preferredTransport: "JSONRPC",
  };
}

function textOf(message: unknown): string {
  const parts = (message as { parts?: { text?: string }[] } | null)?.parts ?? [];
  return parts.map((p) => p.text ?? "").filter(Boolean).join("\n");
}

/** A session as an A2A task, in `family`'s shapes. */
async function task(env: Env, s: SessionId, family: Family, rejected: boolean, history: unknown[] = []) {
  const summary = await session(env, s).summary();
  const root = rejected ? null : await swarm(env, s).rootStatus();
  const st = summary?.state ?? "queued";
  const state = rejected ? "rejected" : st === "done" ? "completed" : st === "failed" ? "failed" : st === "cancelled" ? "canceled" : st === "queued" || st === "starting" ? "submitted" : "working";
  const id = s.slice("session:".length);
  const text = root?.result ?? "";
  if (family === "v1") {
    return {
      id,
      contextId: id,
      status: { state: V1_STATES[state], timestamp: summary?.updated_at ?? new Date().toISOString() },
      artifacts: state === "completed" ? [{ artifactId: "result", name: "result", parts: [{ text, mediaType: "text/plain" }] }] : [],
      history,
    };
  }
  return {
    kind: "task",
    id,
    contextId: id,
    status: { state, timestamp: summary?.updated_at ?? new Date().toISOString() },
    artifacts: state === "completed" ? [{ artifactId: "result", name: "result", parts: [{ kind: "text", text }] }] : [],
    history,
  };
}

/** `GET /a2a/:name/.well-known/agent-card.json` and `POST /a2a/:name`. */
export async function a2aRoute(req: Request, env: Env, name: string, cardPath: boolean): Promise<Response> {
  const snap = (await registry(env).snapshot())!;
  const endpoint = snap.items.find((i): i is Endpoint => i.kind === "a2a_endpoint" && i.name === name);
  const token = bearer(req);
  const sha = token ? await sha256(token) : null;
  if (!endpoint || !sha || !(await user(env).a2aAuthorized(name, sha))) return new Response("unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } });
  const origin = new URL(req.url).origin;
  if (cardPath) return req.method === "GET" ? Response.json(card(endpoint, origin)) : new Response("method not allowed", { status: 405 });
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  let body: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
  try {
    body = JSON.parse(await req.text());
  } catch {
    return rpcError(null, -32700, "parse error");
  }
  const m = typeof body.method === "string" ? METHODS[body.method] : undefined;
  if (!m) return rpcError(body.id, -32601, "method not found");
  const params = body.params ?? {};
  if (m.op === "get" || m.op === "cancel") {
    const id = typeof params.id === "string" ? params.id : "";
    const s = `session:${id}` as SessionId;
    const known = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id) ? await user(env).a2aTask(name, s) : null;
    if (!known) return rpcError(body.id, -32001, "task not found");
    if (m.op === "cancel" && !known.rejected) await swarm(env, s).kill("root", "cancelled", { kind: "a2a_client", endpoint: endpoint.name });
    return rpc(body.id, { result: await task(env, s, m.family, known.rejected) });
  }
  const message = params.message as { messageId?: string; taskId?: string } | undefined;
  const text = textOf(message);
  if (!message || !text) return rpcError(body.id, -32602, "message with a text part required");
  if (message.taskId) return rpcError(body.id, -32602, "follow-ups unsupported");
  if (!(await user(env).a2aSendAllowed(sha, SEND_PER_MINUTE))) return rpcError(body.id, -32000, "rate_limited", 429);
  const live = await user(env).a2aLiveTrees(name);
  if (live >= (endpoint.max_live_trees ?? 2)) return rpcError(body.id, -32001, "busy", 429);
  const profile = snap.items.find((i): i is Profile => i.kind === "profile" && i.name === endpoint.profile);
  if (!profile?.harness || !profile.model) return rpcError(body.id, -32603, "the endpoint's profile names no harness and model");
  const v = communication({ subject: "message", texts: [text], parts: 1, data_bytes: 0, roster_problem: null, pair_rounds: 0, max_pair_rounds: 1, repeated: false, budget_problem: null, inbound: true });
  const from = { kind: "a2a_client" as const, endpoint: endpoint.name };
  const created = await user(env).a2aCreate({
    endpoint,
    profile,
    text,
    prompt: `${A2A_INBOUND_PREFIX}\n\n${text}`,
    verdict: v,
    from,
    limits: endpoint.limits ?? INBOUND_LIMITS,
    message_id: `msg_${ulid()}`,
  });
  if ("error" in created) return rpcError(body.id, -32603, created.error);
  const history = [m.family === "v1" ? { messageId: message.messageId ?? "", role: "ROLE_USER", parts: [{ text, mediaType: "text/plain" }] } : { kind: "message", messageId: message.messageId ?? "", role: "user", parts: [{ kind: "text", text }] }];
  const t = await task(env, created.session, m.family, created.rejected, history);
  return rpc(body.id, { result: m.family === "v1" ? { task: t } : t });
}
