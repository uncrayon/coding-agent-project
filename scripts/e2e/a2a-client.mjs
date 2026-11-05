// An external A2A client for the M3 acceptance, built only from the A2A SDK's own clients.
//
//   node scripts/e2e/a2a-client.mjs --url <agent url> [--token <bearer>] card
//   node scripts/e2e/a2a-client.mjs --url <agent url> --token <bearer> [--v03] send <text> [--wait <ms>]
//
// Prints one JSON line: the card, or { status, task } with the task polled to a terminal state.
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { Role, TaskState } from "@a2a-js/sdk";
import { ClientFactory, ClientFactoryOptions, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { LegacyJsonRpcTransport } from "@a2a-js/sdk/compat/v0_3/client";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { url: { type: "string" }, token: { type: "string" }, v03: { type: "boolean", default: false }, wait: { type: "string", default: "240000" } } });
const authFetch = (input, init = {}) => {
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  if (values.token) headers.set("authorization", `Bearer ${values.token}`);
  return fetch(input, { ...init, headers });
};
const out = (v) => console.log(JSON.stringify(v));
const [cmd, ...rest] = positionals;

if (cmd === "card") {
  const r = await authFetch(new URL(".well-known/agent-card.json", values.url));
  out({ status: r.status, card: r.ok ? await r.json() : null });
  process.exit(0);
}

const message = { messageId: randomBytes(8).toString("hex"), contextId: "", taskId: "", role: Role.ROLE_USER, parts: [{ content: { $case: "text", value: rest.join(" ") }, metadata: undefined, filename: "", mediaType: "text/plain" }], metadata: undefined, extensions: [], referenceTaskIds: [] };
/** The SDK's v1.0 client gives states as its enum's numbers; v0.3 gives lowercase strings. */
const stateOf = (t) => {
  const s = t?.status?.state;
  return typeof s === "number" ? TaskState[s] : s;
};
const terminal = (s) => /COMPLETED|FAILED|CANCELED|REJECTED|INPUT_REQUIRED|^completed$|^failed$|^canceled$|^rejected$/.test(String(s ?? ""));
try {
  const t0 = Date.now();
  let get;
  let task;
  if (values.v03) {
    const tr = new LegacyJsonRpcTransport({ endpoint: values.url, fetchImpl: authFetch });
    task = await tr.sendMessage({ tenant: "", message, configuration: undefined, metadata: undefined });
    get = (id) => tr.getTask({ tenant: "", id, historyLength: undefined });
  } else {
    const factory = new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, { transports: [new JsonRpcTransportFactory({ fetchImpl: authFetch })], cardResolver: new DefaultAgentCardResolver({ fetchImpl: authFetch }) }));
    const c = await factory.createFromUrl(values.url);
    task = await c.sendMessage({ tenant: "", message, configuration: undefined, metadata: undefined });
    get = (id) => c.getTask({ tenant: "", id, historyLength: undefined });
  }
  task = task?.task ?? task;
  const sent = { id: task.id, state: stateOf(task) };
  while (!terminal(stateOf(task)) && Date.now() - t0 < Number(values.wait)) {
    await new Promise((r) => setTimeout(r, 2000));
    task = await get(task.id);
  }
  const text = (task.artifacts ?? []).flatMap((a) => a.parts ?? []).map((p) => p.content?.value ?? p.text ?? "").join("");
  out({ ok: true, sent, id: task.id, state: stateOf(task), text, ms: Date.now() - t0 });
} catch (e) {
  out({ ok: false, error: String(e?.message ?? e), code: e?.code ?? null });
}
