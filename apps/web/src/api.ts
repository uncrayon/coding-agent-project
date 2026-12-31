// The PWA's HTTP boundary. Every response body goes through the protocol parser before the UI
// sees it; a failure is a typed `ApiError`, a parse failure or a network failure.
import { parseApi, type ApiBody, type ApiError, type BoardView, type EventsPage, type PairKind, type SetLoginRequest, type TreeView, type UserSettings, type WorkItem } from "@alethio/protocol";
import { PAGE_LIMIT, type Page } from "./transport.ts";

export type Failure = ApiError | { error: "network" } | { error: "malformed"; status: number };
export type Result<T> = { ok: true; value: T } | { ok: false; status: number; failure: Failure };

type Value<K extends ApiBody> = Extract<ReturnType<typeof parseApi<K>>, { ok: true }>["value"];

async function call<K extends ApiBody>(method: "GET" | "POST", path: string, reply: K, body?: unknown): Promise<Result<Value<K>>> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    return { ok: false, status: 0, failure: { error: "network" } };
  }
  const text = await res.text();
  if (res.ok) {
    const parsed = parseApi(reply, text);
    if (!parsed.ok) return { ok: false, status: res.status, failure: { error: "malformed", status: res.status } };
    return { ok: true, value: parsed.value as Value<K> };
  }
  const err = parseApi("api_error", text);
  return { ok: false, status: res.status, failure: err.ok ? err.value : { error: "malformed", status: res.status } };
}

/** A body only the control plane and the PWA share (M3 tree and board views), checked for its shape. */
async function getView<T>(path: string, valid: (v: unknown) => boolean): Promise<Result<T>> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: "same-origin" });
  } catch {
    return { ok: false, status: 0, failure: { error: "network" } };
  }
  const text = await res.text();
  let v: unknown = null;
  try {
    v = JSON.parse(text);
  } catch {
    // Not JSON.
  }
  if (res.ok && valid(v)) return { ok: true, value: v as T };
  const err = parseApi("api_error", text);
  return { ok: false, status: res.status, failure: err.ok ? err.value : { error: "malformed", status: res.status } };
}

const has = (k: string) => (v: unknown) => typeof v === "object" && v !== null && Array.isArray((v as Record<string, unknown>)[k]);
const list = (v: unknown) => Array.isArray(v);

/** A write whose reply the PWA only needs the status and error of. */
async function send(method: "POST" | "PUT", path: string, body: unknown): Promise<{ ok: boolean; status: number; body: Record<string, unknown> | null }> {
  try {
    const r = await fetch(path, { method, credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await r.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      // Not JSON.
    }
    return { ok: r.ok, status: r.status, body: parsed };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

export type SetLoginResult = { ok: true; revoke_failed: boolean } | { ok: false; failure: Failure };

/** `SetLogin` through the control plane: the node's own answer, or why none came (409 refusal, 503, 504). */
async function setLogin(node: string, req: SetLoginRequest): Promise<SetLoginResult> {
  const r = await send("POST", `/api/nodes/${ulidOf(node)}/login`, req);
  if (r.status === 0) return { ok: false, failure: { error: "network" } };
  if (r.ok) return r.body?.kind === "ok" ? { ok: true, revoke_failed: r.body.revoke_failed === true } : { ok: false, failure: { error: "malformed", status: r.status } };
  const err = parseApi("api_error", JSON.stringify(r.body ?? {}));
  return { ok: false, failure: err.ok ? err.value : { error: "malformed", status: r.status } };
}

/** Cuts a machine off. The reply has no body. */
async function removeNode(node: string): Promise<{ ok: true } | { ok: false; failure: Failure }> {
  try {
    const r = await fetch(`/api/nodes/${ulidOf(node)}`, { method: "DELETE", credentials: "same-origin" });
    if (r.ok) return { ok: true };
    const err = parseApi("api_error", await r.text());
    return { ok: false, failure: err.ok ? err.value : { error: "malformed", status: r.status } };
  } catch {
    return { ok: false, failure: { error: "network" } };
  }
}

export interface RepoSummary {
  repo: string;
  trunk: string;
  tip: string | null;
}

export const api = {
  tree: (ulid: string) => getView<TreeView>(`/api/trees/${ulid}`, has("agents")),
  board: (ulid: string) => getView<BoardView>(`/api/trees/${ulid}/board`, has("tasks")),
  kill: async (ulid: string, agent: string, client_request_id: string): Promise<boolean> => {
    try {
      const r = await fetch(`/api/trees/${ulid}/kill`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent, client_request_id }) });
      return r.ok;
    } catch {
      return false;
    }
  },
  me: () => call("GET", "/api/me", "me_response"),
  claim: (code: string, name: string, ticket: string | null = null) => call("POST", "/api/pair/claim", "pair_claim_response", { code, kind: "device", name, ...(ticket ? { ticket } : {}) }),
  /** A code for another device or machine; the reply also carries the M4 pairing link (`#pair=<code>.<ticket>`). */
  pairCode: (kind: Exclude<PairKind, "viewer">) => send("POST", "/api/pair/codes", { kind }),
  settings: () => call("GET", "/api/me/settings", "user_settings"),
  putSettings: (s: UserSettings) => send("PUT", "/api/me/settings", s),
  nodes: () => call("GET", "/api/nodes", "node_view_list"),
  setLogin,
  removeNode,
  replication: () => call("GET", "/api/replication", "replication_status"),
  handoff: (to: string, client_request_id: string) => send("POST", "/api/replication/handoff", { to, client_request_id }),
  force: (acknowledge_lag: number, client_request_id: string) => send("POST", "/api/replication/force", { acknowledge_lag, client_request_id }),
  makeSync: (cp: string) => send("POST", "/api/replication/sync", { cp }),
  link: (cp: string) => call("POST", "/api/me/links", "me_links_response", { cp }),
  login: (ticket: string) => send("POST", "/api/login", { ticket }),
  workItems: () => getView<WorkItem[]>("/api/work-items", list),
  dismiss: (id: string) => send("POST", `/api/work-items/${id}/dismiss`, {}),
  repos: () => getView<RepoSummary[]>("/api/repos", list),
  sessions: () => call("GET", "/api/sessions", "session_list"),
  create: (body: object) => call("POST", "/api/sessions", "create_session_response", body),
  decide: (ulid: string, request_id: string, option_id: string) => call("POST", `/api/sessions/${ulid}/approvals`, "seq_response", { request_id, option_id }),
  cancel: (ulid: string, client_request_id: string) => call("POST", `/api/sessions/${ulid}/cancel`, "seq_response", { client_request_id }),
  message: (ulid: string, client_request_id: string, text: string) => call("POST", `/api/sessions/${ulid}/messages`, "seq_response", { client_request_id, text }),
  events: (ulid: string, after: number) => eventsPage(`/api/sessions/${ulid}/events?after=${after}&limit=${PAGE_LIMIT}`),
};

/** The close codes the stream would have sent for these statuses; anything else is a dropped connection. */
const PAGE_CLOSE: Record<number, number> = { 401: 4401, 403: 4403, 404: 4404 };

/** One events page, checked, in its wire form: the stream frame built from it is parsed again by `ingest`, as a WebSocket frame is. */
async function eventsPage(path: string): Promise<Page> {
  try {
    const r = await fetch(path, { credentials: "same-origin" });
    if (!r.ok) return { close: PAGE_CLOSE[r.status] ?? 1006 };
    const text = await r.text();
    return parseApi("events_page", text).ok ? (JSON.parse(text) as EventsPage) : { close: 1006 };
  } catch {
    return { close: 1006 };
  }
}

/** A client request id. `crypto.randomUUID` needs a secure context, which plain HTTP on a LAN address is not. */
export function requestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `crq_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export const ulidOf = (id: string) => id.slice(id.indexOf(":") + 1);
