// The PWA's HTTP boundary. Every response body goes through the protocol parser before the UI
// sees it; a failure is a typed `ApiError`, a parse failure or a network failure.
import { parseApi, type ApiBody, type ApiError, type BoardView, type TreeView } from "@alethio/protocol";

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
    return parsed.ok ? { ok: true, value: parsed.value as Value<K> } : { ok: false, status: res.status, failure: { error: "malformed", status: res.status } };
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
  claim: (code: string, name: string) => call("POST", "/api/pair/claim", "pair_claim_response", { code, kind: "device", name }),
  nodes: () =>
    call("GET", "/api/nodes", "node_list"),
  sessions: () => call("GET", "/api/sessions", "session_list"),
  create: (body: object) => call("POST", "/api/sessions", "create_session_response", body),
  decide: (ulid: string, request_id: string, option_id: string) => call("POST", `/api/sessions/${ulid}/approvals`, "seq_response", { request_id, option_id }),
  cancel: (ulid: string, client_request_id: string) => call("POST", `/api/sessions/${ulid}/cancel`, "seq_response", { client_request_id }),
};

/** A client request id. `crypto.randomUUID` needs a secure context, which plain HTTP on a LAN address is not. */
export function requestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `crq_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export const ulidOf = (id: string) => id.slice(id.indexOf(":") + 1);
