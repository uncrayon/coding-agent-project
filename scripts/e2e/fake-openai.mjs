#!/usr/bin/env node
// Fake OpenAI for M5.2 (docs/M5.2-PLAN.md §2). The plan half lives here: POST /v1/responses and
// GET /v1/models under any path prefix, so each harness run gets its own prefix and its requests
// are told apart. The OAuth half (OpenID configuration, JWKS, authorize, token, revocation) is
// fake-openai-oauth.mjs, mounted in front of the plan half.
//
// Modes. `record` accepts every field and header and keeps names only (P0-A rows 9 to 12, 18, 19).
// `strict` applies the documented plan rules of §1.8 until row L3 replaces them: store:false and
// stream:true, the documented unsupported fields and hosted tools refused, system-role items
// refused, application headers outside the allowlist refused, and the bearer checked against the
// OAuth half's current access tokens.
//
// The log keeps key names, item types, tool types and header names. Never a value, an
// Authorization header, a prompt or a tool output.
//
//   node scripts/e2e/fake-openai.mjs [--port <n>] [--mode record|strict] [--log <file>]   prints `LISTENING <port>`
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";

/** OpenAI's documented unsupported top-level fields (§1.8 `strip`, before L3). */
export const DOCUMENTED_STRIP = [
  "max_output_tokens", "temperature", "top_p", "top_logprobs", "metadata", "max_tool_calls", "moderation", "multi_agent", "prompt",
  "prompt_cache_retention", "safety_identifier", "truncation", "user", "conversation", "background", "service_tier",
];
/** Hosted tool types the docs call unsupported (§1.8 `drop_tool_types`). */
export const DOCUMENTED_DROP_TOOL_TYPES = ["image_generation", "tool_search", "file_search", "code_interpreter", "computer_use_preview", "mcp", "programmatic_tool_calling"];
/** Application headers the plan route may send (§1.8). */
export const PLAN_HEADERS = ["content-type", "accept", "user-agent"];
/** Transport headers §1.8 names; the fake ignores exactly these. */
export const TRANSPORT_HEADERS = ["host", "content-length", "content-encoding", "accept-encoding", "authorization", "connection", "transfer-encoding"];

export const FAKE_MODELS = [
  { slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", context_window: 272000, max_output_tokens: 128000 },
  { slug: "gpt-5.5-mini", display_name: "GPT-5.5 mini", visibility: "list", context_window: 272000, max_output_tokens: 128000 },
  { slug: "gpt-hidden-internal", display_name: "Hidden", visibility: "hide", context_window: 8000, max_output_tokens: 1000 },
];

const id = (p) => `${p}_${randomBytes(12).toString("hex")}`;

/** A short digest of the harness's own developer and system messages, to compare its prompt across configs. */
function developerSha(input) {
  const text = input.filter((i) => i?.role === "developer" || i?.role === "system").map((i) => (typeof i.content === "string" ? i.content : JSON.stringify(i.content ?? ""))).join("\n");
  return text ? createHash("sha256").update(text).digest("hex").slice(0, 16) : null;
}

/** Names-only description of a Responses body. */
export function describeBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { keys: [] };
  const keysOf = (v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).sort() : v === undefined ? null : typeof v);
  const input = Array.isArray(body.input) ? body.input : typeof body.input === "string" ? [{ type: "input_text_string" }] : [];
  const flatTools = (list) => (Array.isArray(list) ? list : []).flatMap((t) => [t?.type ?? "(none)", ...(Array.isArray(t?.tools) ? flatTools(t.tools).map((x) => `${t.type}/${x}`) : [])]);
  const choice = body.tool_choice;
  return {
    keys: Object.keys(body).sort(),
    model: typeof body.model === "string" ? body.model : null,
    stream: body.stream ?? null,
    store: body.store ?? null,
    previous_response_id: body.previous_response_id !== undefined,
    input: input.map((i) => ({
      type: i?.type ?? (i?.role ? "message(untyped)" : "(none)"),
      ...(i?.role ? { role: i.role } : {}),
      ...(typeof i?.id === "string" ? { has_id: true } : {}),
      ...(typeof i?.encrypted_content === "string" ? { encrypted: true } : {}),
      ...(i?.type && i.type !== "message" ? { keys: Object.keys(i).sort() } : {}),
    })),
    reasoning_keys: keysOf(body.reasoning),
    text_keys: keysOf(body.text),
    include: Array.isArray(body.include) ? body.include.filter((x) => typeof x === "string") : body.include === undefined ? null : typeof body.include,
    stream_options_keys: keysOf(body.stream_options),
    tools: flatTools(body.tools),
    tool_names: (Array.isArray(body.tools) ? body.tools : []).map((t) => t?.name ?? t?.type ?? null),
    tool_choice: choice === undefined ? null : typeof choice === "string" ? choice : `object:${choice?.type ?? "?"}`,
    parallel_tool_calls: body.parallel_tool_calls ?? null,
    client_metadata_keys: keysOf(body.client_metadata),
    instructions: typeof body.instructions === "string" ? "string" : body.instructions === undefined ? null : typeof body.instructions,
    instructions_sha256: typeof body.instructions === "string" ? createHash("sha256").update(body.instructions).digest("hex").slice(0, 16) : null,
    developer_sha256: developerSha(input),
    reasoning: body.reasoning && typeof body.reasoning === "object" ? Object.fromEntries(Object.entries(body.reasoning).filter(([, v]) => typeof v === "string" || v === null)) : null,
  };
}

const MARKER = /\[\[fake:([a-z_]+)(?:=([^\]]*))?\]\]/g;

/**
 * The text of this turn's prompt, read in memory only to pick a reply: the last user message
 * that carries a marker, among the messages after the last assistant message and after the last
 * tool call or output. dsh adds a context message after the prompt, and Codex's compacted history
 * repeats earlier prompts, so neither the last user message nor all of them would do. A turn cut
 * short ends in tool items with no assistant message, so the next turn's prompt must not reach
 * back past them to the cut turn's marker.
 */
function lastUserText(body) {
  if (typeof body?.input === "string") return body.input;
  const input = Array.isArray(body?.input) ? body.input : [];
  const after = input.findLastIndex((it) => it?.role === "assistant") + 1;
  const last = input.findLastIndex((it) => it?.role === "user");
  let from = Math.max(last, after);
  while (from > after && input[from - 1]?.role && input[from - 1].role !== "assistant") from--;
  const texts = input
    .slice(from, last + 1)
    .filter((it) => it?.role === "user")
    .map((it) => (typeof it.content === "string" ? it.content : Array.isArray(it.content) ? it.content.map((c) => c?.text ?? "").join("\n") : ""));
  return texts.findLast((t) => t.match(MARKER)) ?? texts.at(-1) ?? "";
}

/** Tool outputs since the last user message. */
function outputsSinceUser(body) {
  const input = Array.isArray(body?.input) ? body.input : [];
  let n = 0;
  for (let i = input.length - 1; i >= 0; i--) {
    const it = input[i];
    if (it?.role === "user") break;
    if (typeof it?.type === "string" && it.type.endsWith("_output")) n++;
  }
  return n;
}

/** `[[fake:key=value]]` markers in the last user message. */
export function markers(body) {
  const out = {};
  for (const m of lastUserText(body).matchAll(MARKER)) out[m[1]] = m[2] ?? true;
  return out;
}

/** The harness's shell-like function tool and arguments that run `cmd` in it, from its own schema. */
export function shellCall(body, cmd) {
  const flat = (list, ns) => (Array.isArray(list) ? list : []).flatMap((t) => (t?.type === "namespace" ? flat(t.tools, `${t.name}.`) : [{ ...t, qname: `${ns}${t.name ?? ""}` }]));
  const tools = flat(body?.tools, "").filter((t) => t.type === "function");
  const pref = ["shell_command", "exec_command", "shell", "bash", "Bash", "run_command", "terminal", "execute_command"];
  const tool = pref.map((n) => tools.find((t) => t.name === n)).find(Boolean) ?? tools.find((t) => /shell|bash|command|exec|terminal/i.test(t.name ?? ""));
  if (!tool) return null;
  const props = tool.parameters?.properties ?? {};
  const args = {};
  if (props.command?.type === "array") args.command = ["bash", "-lc", cmd];
  else if (props.command) args.command = cmd;
  else if (props.cmd) args.cmd = cmd;
  else if (props.script) args.script = cmd;
  else args[Object.keys(props)[0] ?? "command"] = cmd;
  for (const r of tool.parameters?.required ?? []) {
    if (args[r] !== undefined) continue;
    const t = props[r]?.type;
    args[r] = t === "number" || t === "integer" ? 30000 : t === "boolean" ? false : t === "array" ? [] : r === "description" ? "probe" : "";
  }
  if (props.workdir && args.workdir === "") delete args.workdir;
  return { name: tool.name, args };
}

/**
 * The default script. A request with no function tools (a title, a summary, a compaction) gets
 * text. Otherwise the last user message's markers decide: `tool=<n>` asks for n shell calls in
 * a row, then text; `case=<name>` answers with one of the row 12 outcomes; `big_usage` reports a
 * usage near the context window, so Codex compacts on the next turn.
 */
export function defaultReply(body) {
  const m = markers(body);
  if (m.case) return { kind: "case", case: m.case };
  const done = outputsSinceUser(body);
  const want = m.tool === true ? 1 : Number(m.tool ?? 0);
  if (want > done) {
    const call = shellCall(body, m.cmd ? String(m.cmd) : `echo probe-step-${done + 1}`);
    if (call) return { kind: "tool", call, usage: m.big_usage ? 250000 : null, parallel: Number(m.parallel ?? 1) };
  }
  return { kind: "text", text: done ? `done after ${done} tool calls` : "probe reply", usage: m.big_usage ? 250000 : null };
}

/** Row 12's answers (§1.8's outcome table), by name. */
export const CASES = {
  signed_out: { status: 403, code: "chatgpt_signed_out", type: "alethio_plan" },
  expired: { status: 403, code: "chatgpt_expired", type: "alethio_plan" },
  not_eligible: { status: 403, code: "chatgpt_not_eligible", type: "alethio_plan" },
  refused: { status: 403, code: "chatgpt_refused", type: "alethio_plan" },
  unavailable: { status: 503, code: "chatgpt_unavailable", type: "alethio_plan" },
  usage_limit: { status: 429, code: "chatgpt_usage_limit", type: "alethio_plan", retryAfter: 30 },
  usage_limit_midstream: { midstream: "chatgpt_usage_limit" },
  truncated: { truncated: true },
  unsupported: { status: 400, code: "unsupported:temperature", type: "alethio_plan" },
  plan_busy: { status: 429, code: "plan_busy", type: "alethio_plan" },
  plan_turn_cap: { status: 429, code: "plan_turn_cap", type: "alethio_plan" },
  plan_hourly_cap: { status: 429, code: "plan_hourly_cap", type: "alethio_plan", retryAfter: 1800 },
  plan_outside_turn: { status: 403, code: "plan_outside_turn", type: "alethio_plan" },
  bare_401: { status: 401, code: null, type: "invalid_request_error" },
};

const sse = (res, ev) => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);

async function streamResponse(res, body, reply, { truncate = false, failCode = null, failAfterText = false } = {}) {
  const respId = id("resp");
  const model = body?.model ?? "fake";
  let seq = 0;
  const base = { id: respId, object: "response", created_at: Math.floor(Date.now() / 1000), model, status: "in_progress", store: false, output: [], usage: null };
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-request-id": id("req"), "openai-organization": "org-fake", "x-codex-primary-used-percent": "1", ...(reply.headers ?? {}) });
  sse(res, { type: "response.created", sequence_number: seq++, response: base });
  sse(res, { type: "response.in_progress", sequence_number: seq++, response: base });
  if (reply.holdMs) {
    await new Promise((ok) => setTimeout(ok, reply.holdMs));
    if (res.destroyed) return;
  }
  const output = [];
  const wantsEncrypted = Array.isArray(body?.include) && body.include.includes("reasoning.encrypted_content");
  const reasoning = { id: id("rs"), type: "reasoning", summary: [], ...(wantsEncrypted ? { encrypted_content: randomBytes(48).toString("base64") } : {}) };
  sse(res, { type: "response.output_item.added", sequence_number: seq++, output_index: 0, item: { ...reasoning, encrypted_content: undefined } });
  sse(res, { type: "response.output_item.done", sequence_number: seq++, output_index: 0, item: reasoning });
  output.push(reasoning);
  if (failCode && !failAfterText) {
    sse(res, { type: "response.failed", sequence_number: seq++, response: { ...base, status: "failed", error: { code: failCode, message: "fake failure" } } });
    return res.end();
  }
  if (reply.kind === "tool") {
    for (let k = 0; k < Math.max(1, reply.parallel ?? 1); k++) {
      const item = { id: id("fc"), type: "function_call", status: "completed", call_id: id("call"), name: reply.call.name, ...(reply.call.namespace ? { namespace: reply.call.namespace } : {}), arguments: JSON.stringify(reply.call.args) };
      const idx = output.length;
      sse(res, { type: "response.output_item.added", sequence_number: seq++, output_index: idx, item: { ...item, status: "in_progress", arguments: "" } });
      sse(res, { type: "response.function_call_arguments.delta", sequence_number: seq++, item_id: item.id, output_index: idx, delta: item.arguments });
      sse(res, { type: "response.function_call_arguments.done", sequence_number: seq++, item_id: item.id, output_index: idx, arguments: item.arguments });
      sse(res, { type: "response.output_item.done", sequence_number: seq++, output_index: idx, item });
      output.push(item);
    }
  } else {
    const text = reply.text ?? "ok";
    const msg = { id: id("msg"), type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] };
    const idx = output.length;
    sse(res, { type: "response.output_item.added", sequence_number: seq++, output_index: idx, item: { ...msg, status: "in_progress", content: [] } });
    sse(res, { type: "response.content_part.added", sequence_number: seq++, item_id: msg.id, output_index: idx, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
    sse(res, { type: "response.output_text.delta", sequence_number: seq++, item_id: msg.id, output_index: idx, content_index: 0, delta: text });
    if (truncate) return res.end();
    if (failCode) {
      sse(res, { type: "response.failed", sequence_number: seq++, response: { ...base, status: "failed", error: { code: failCode, message: "fake failure" } } });
      return res.end();
    }
    sse(res, { type: "response.output_text.done", sequence_number: seq++, item_id: msg.id, output_index: idx, content_index: 0, text });
    sse(res, { type: "response.content_part.done", sequence_number: seq++, item_id: msg.id, output_index: idx, content_index: 0, part: msg.content[0] });
    sse(res, { type: "response.output_item.done", sequence_number: seq++, output_index: idx, item: msg });
    output.push(msg);
  }
  const inTok = reply.usage ?? 1200;
  const usage = { input_tokens: inTok, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: inTok + 20 };
  sse(res, { type: "response.completed", sequence_number: seq++, response: { ...base, status: "completed", output, usage } });
  res.end();
}

function errorBody(res, status, code, { type = "invalid_request_error", param = null, retryAfter = null, message = "fake error", headers: extra = {}, json = null, location = null } = {}) {
  const headers = { "content-type": "application/json", ...extra };
  if (retryAfter !== null) headers["retry-after"] = String(retryAfter);
  if (location !== null) headers.location = location;
  res.writeHead(status, headers);
  res.end(location !== null ? "" : JSON.stringify(json ?? { error: { type, code, param, message } }));
}

/** Rule check of the strict mode; returns the first refusal or null. */
export function strictRefusal(body, headerNames, rules) {
  for (const h of headerNames) if (!rules.headers.includes(h) && !TRANSPORT_HEADERS.includes(h)) return { status: 400, code: "subscription_sharing_unsupported_capability", param: `header:${h}` };
  if (body?.stream !== true) return { status: 400, code: "subscription_sharing_unsupported_capability", param: "stream" };
  if (body?.store !== false) return { status: 400, code: "subscription_sharing_unsupported_capability", param: "store" };
  if (body?.previous_response_id !== undefined) return { status: 400, code: "subscription_sharing_unsupported_capability", param: "previous_response_id" };
  for (const k of Object.keys(body ?? {})) if (rules.strip.includes(k)) return { status: 400, code: "subscription_sharing_unsupported_capability", param: k };
  for (const t of body?.tools ?? []) if (rules.dropToolTypes.includes(t?.type)) return { status: 400, code: "subscription_sharing_unsupported_capability", param: `tools.${t.type}` };
  for (const it of body?.input ?? []) if (it?.role === "system") return { status: 400, code: "subscription_sharing_unsupported_capability", param: "input.role.system" };
  return null;
}

function modelsBody(models = FAKE_MODELS) {
  return {
    object: "list",
    data: models.filter((m) => m.visibility === "list").map((m) => ({ id: m.slug, object: "model", created: 0, owned_by: "openai" })),
    models,
  };
}

function decodeBody(buf, encoding) {
  if (!encoding || encoding === "identity") return buf;
  if (encoding === "gzip") return gunzipSync(buf);
  if (encoding === "deflate") return inflateSync(buf);
  if (encoding === "zstd") return zstdDecompressSync(buf);
  throw new Error(`unknown content-encoding ${encoding}`);
}

/**
 * Starts the fake. `reply(body, entry)` overrides the default script; `oauth` is the OAuth half
 * (fake-openai-oauth.mjs), which serves its own paths and says which bearers are current.
 */
export async function startFakeOpenai({ port = 0, mode = "record", log = null, reply: baseReply = defaultReply, oauth = null, rules = {}, bodyLimit = null, strictFor = () => true } = {}) {
  const queue = [];
  let refuseAll = null;
  let modelsFailing = false;
  let models = FAKE_MODELS;
  const reply = async (body, entry) => {
    const next = queue.shift();
    if (next === undefined) return baseReply(body, entry);
    return typeof next === "function" ? next(body, entry) : next;
  };
  const strictRules = { strip: rules.strip ?? DOCUMENTED_STRIP, dropToolTypes: rules.dropToolTypes ?? DOCUMENTED_DROP_TOOL_TYPES, headers: rules.headers ?? PLAN_HEADERS };
  const requests = [];
  const inflight = new Map();
  const maxInflight = new Map();
  let n = 0;
  const record = (entry) => {
    requests.push(entry);
    if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (oauth && (await oauth.handle(req, res, url))) return;
    const m = url.pathname.match(/^(.*)\/v1\/(responses|models)(\/.*)?$/);
    const headerNames = Object.keys(req.headers).map((h) => h.toLowerCase()).sort();
    const entry = { at: new Date().toISOString(), n: ++n, method: req.method, path: url.pathname, prefix: m ? m[1] : null, route: m ? `${m[2]}${m[3] ?? ""}` : null, query_keys: [...url.searchParams.keys()].sort(), headers: headerNames, upgrade: req.headers.upgrade ?? null };
    const auth = req.headers.authorization ?? "";
    entry.bearer = auth.startsWith("Bearer ") ? (oauth ? (oauth.isAccessToken(auth.slice(7)) ? "current" : "other") : "present") : auth ? "other_scheme" : "none";
    if (!m) {
      entry.status = 404;
      record(entry);
      return errorBody(res, 404, "not_found");
    }
    if (mode === "strict" && strictFor(entry.prefix) && entry.bearer !== "current" && oauth) {
      entry.status = 401;
      record(entry);
      return errorBody(res, 401, null, { type: "invalid_request_error", message: "bad bearer" });
    }
    if (refuseAll !== null) {
      entry.status = refuseAll;
      entry.refused = "refuse_all";
      record(entry);
      return errorBody(res, refuseAll, "refused_by_test");
    }
    if (m[2] === "models" && req.method === "GET") {
      if (modelsFailing) {
        entry.status = 503;
        record(entry);
        return errorBody(res, 503, "usage_unavailable", { type: "server_error" });
      }
      entry.status = 200;
      record(entry);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(modelsBody(models)));
    }
    if (m[2] !== "responses" || req.method !== "POST" || m[3]) {
      entry.status = 404;
      record(entry);
      return errorBody(res, 404, "route_not_supported");
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    entry.body_bytes = raw.length;
    entry.encoding = req.headers["content-encoding"] ?? null;
    let body;
    try {
      body = JSON.parse(decodeBody(raw, entry.encoding).toString("utf8"));
    } catch (e) {
      entry.status = 400;
      entry.parse_error = e.message.slice(0, 80);
      record(entry);
      return errorBody(res, 400, "invalid_json");
    }
    Object.assign(entry, describeBody(body));
    const key = entry.prefix ?? "";
    const now = (inflight.get(key) ?? 0) + 1;
    inflight.set(key, now);
    maxInflight.set(key, Math.max(maxInflight.get(key) ?? 0, now));
    entry.inflight_at_start = now;
    res.on("close", () => inflight.set(key, (inflight.get(key) ?? 1) - 1));
    if (bodyLimit !== null && raw.length > bodyLimit) {
      entry.status = 413;
      record(entry);
      return errorBody(res, 413, "request_too_large");
    }
    if (mode === "strict" && strictFor(entry.prefix)) {
      const refusal = strictRefusal(body, headerNames, strictRules);
      if (refusal) {
        entry.status = refusal.status;
        entry.refused = refusal.param;
        record(entry);
        return errorBody(res, refusal.status, refusal.code, { param: refusal.param });
      }
    }
    const r = await reply(body, entry);
    entry.reply = r.kind === "case" ? `case:${r.case}` : r.kind;
    if (r.kind === "case") {
      const c = CASES[r.case];
      if (!c) {
        entry.status = 500;
        record(entry);
        return errorBody(res, 500, "unknown_case");
      }
      if (c.truncated) {
        entry.status = 200;
        record(entry);
        return streamResponse(res, body, { kind: "text", text: "partial" }, { truncate: true });
      }
      if (c.midstream) {
        entry.status = 200;
        record(entry);
        return streamResponse(res, body, { kind: "text" }, { failCode: c.midstream });
      }
      entry.status = c.status;
      record(entry);
      return errorBody(res, c.status, c.code, { type: c.type, retryAfter: c.retryAfter ?? null });
    }
    if (r.kind === "status") {
      entry.status = r.status;
      record(entry);
      return errorBody(res, r.status, r.code ?? null, { param: r.param ?? null, retryAfter: r.retryAfter ?? null, type: r.type, message: r.message, headers: r.headers, json: r.json ?? null, location: r.location ?? null });
    }
    if (r.kind === "midstream") {
      entry.status = 200;
      record(entry);
      return streamResponse(res, body, { kind: "text", text: r.text ?? "partial", headers: r.headers }, { failCode: r.code, failAfterText: r.afterText === true });
    }
    if (r.kind === "truncate") {
      entry.status = 200;
      record(entry);
      return streamResponse(res, body, { kind: "text", text: "partial" }, { truncate: true });
    }
    entry.status = 200;
    record(entry);
    if (r.delayMs) await new Promise((ok) => setTimeout(ok, r.delayMs));
    streamResponse(res, body, r);
  });
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  const actual = server.address().port;
  return {
    url: `http://127.0.0.1:${actual}`,
    port: actual,
    requests,
    maxInflight: (prefix) => maxInflight.get(prefix) ?? 0,
    /** Replies for the next /v1/responses calls, in order; each is a reply object or `(body, entry) => reply`. */
    script: (...replies) => queue.push(...replies.flat()),
    /** Every later request answers `status` until `refuse(null)`: the stand-in for a signed-out grant. */
    refuse: (status) => {
      refuseAll = status;
    },
    failModels: (on) => {
      modelsFailing = on;
    },
    /** The models /v1/models lists from now on (the default is FAKE_MODELS). */
    setModels: (list) => {
      models = list ?? FAKE_MODELS;
    },
    /** Drops scripted replies nobody consumed. */
    clearScript: () => {
      queue.length = 0;
    },
    close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { parseArgs } = await import("node:util");
  const { values } = parseArgs({ options: { port: { type: "string", default: "0" }, mode: { type: "string", default: "record" }, log: { type: "string" } } });
  let oauth = null;
  try {
    const { createOauthHalf } = await import("./fake-openai-oauth.mjs");
    oauth = createOauthHalf();
  } catch {}
  const fake = await startFakeOpenai({ port: Number(values.port), mode: values.mode, log: values.log ?? null, oauth });
  oauth?.setOrigin?.(fake.url);
  console.log(`LISTENING ${fake.port}`);
}

