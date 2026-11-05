// The PWA's HTTP boundary. Every response body goes through the protocol parser before the UI
// sees it; a failure is a typed `ApiError`, a parse failure or a network failure.
import { parseApi, type ApiBody, type ApiError } from "@alethio/protocol";
import { capabilitiesOf, summaryOf, type NodeSummaryM2, type SummaryM2 } from "../../control-plane/src/pending-protocol.ts";

export type Failure = ApiError | { error: "network" } | { error: "malformed"; status: number };
export type Result<T> = { ok: true; value: T } | { ok: false; status: number; failure: Failure };

type Value<K extends ApiBody> = Extract<ReturnType<typeof parseApi<K>>, { ok: true }>["value"];

/** `refine` reads the M2 fields the protocol parser drops until U1; it gets the parsed value and the raw JSON. */
async function call<K extends ApiBody, R = Value<K>>(
  method: "GET" | "POST",
  path: string,
  reply: K,
  body?: unknown,
  refine: (v: Value<K>, raw: unknown) => R = (v) => v as unknown as R,
): Promise<Result<R>> {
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
    return parsed.ok ? { ok: true, value: refine(parsed.value as Value<K>, JSON.parse(text)) } : { ok: false, status: res.status, failure: { error: "malformed", status: res.status } };
  }
  const err = parseApi("api_error", text);
  return { ok: false, status: res.status, failure: err.ok ? err.value : { error: "malformed", status: res.status } };
}

export const api = {
  me: () => call("GET", "/api/me", "me_response"),
  claim: (code: string, name: string) => call("POST", "/api/pair/claim", "pair_claim_response", { code, kind: "device", name }),
  nodes: () =>
    call("GET", "/api/nodes", "node_list", undefined, (list, raw): NodeSummaryM2[] =>
      list.map((n, i) => ({ ...n, capabilities: capabilitiesOf((raw as { capabilities?: unknown }[])[i]?.capabilities, n.capabilities) })),
    ),
  sessions: () => call("GET", "/api/sessions", "session_list", undefined, (list, raw): SummaryM2[] => list.map((s, i) => summaryOf((raw as unknown[])[i], s))),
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
