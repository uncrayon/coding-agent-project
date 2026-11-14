#!/usr/bin/env node
// Fake Anthropic Messages upstream for M5.2 (docs/M5.2-PLAN.md §2, §6): the keyed upstream for
// gateway sessions. POST /v1/messages under any path prefix (so each run or harness has its own),
// streaming or not, with scripted replies that include `tool_use` Bash and Read calls.
//
// The log keeps key names, tool names, block types, header names and the model. Never a value, an
// `Authorization` or `x-api-key` header, a prompt, or a `tool_result` body.
//
// The default script reads `[[fake:key=value]]` markers in the last user text: `bash=<cmd>` and
// `read=<path>` ask for one tool call each (any number, in the order written), then text. A
// request with no tools gets text. `script(...)` queues exact replies instead:
//   { kind: "text", text }  { kind: "tool", calls: [{ name, input }] }  { kind: "status", status, type, message }
//
//   node scripts/e2e/fake-anthropic.mjs [--port <n>] [--log <file>]      prints `LISTENING <port>`
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const id = (p) => `${p}_${randomBytes(12).toString("hex")}`;
const MARKER = /\[\[fake:([a-z_]+)=([^\]]*)\]\]/g;

const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (c?.type === "text" ? c.text : "")).join("\n") : "");

/** The last user message that carries text, read in memory only to pick a reply. */
function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== "user") continue;
    const t = textOf(messages[i].content);
    if (t) return t;
  }
  return "";
}

/** `tool_result` blocks answered since the last user message with text. */
function resultsSincePrompt(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let n = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "user" && textOf(m.content)) break;
    if (m?.role === "user" && Array.isArray(m.content)) n += m.content.filter((c) => c?.type === "tool_result").length;
  }
  return n;
}

/** Names-only description of a Messages body. */
export function describeBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { keys: [] };
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return {
    keys: Object.keys(body).sort(),
    model: typeof body.model === "string" ? body.model : null,
    stream: body.stream ?? null,
    tool_names: (Array.isArray(body.tools) ? body.tools : []).map((t) => t?.name ?? t?.type ?? null),
    messages: messages.map((m) => ({ role: m?.role ?? null, blocks: Array.isArray(m?.content) ? m.content.map((c) => c?.type ?? "(none)") : [typeof m?.content === "string" ? "text" : "(none)"] })),
    system: body.system === undefined ? null : typeof body.system === "string" ? "string" : "blocks",
    thinking: body.thinking?.type ?? null,
  };
}

/** The default script (see the header). */
export function defaultReply(body) {
  const defs = (Array.isArray(body?.tools) ? body.tools : []).filter((t) => typeof t?.name === "string");
  const tools = defs.map((t) => t.name);
  // Claude Code names its shell tool `Bash`, dsh `bash`; both take `command`, and dsh requires more fields.
  const bash = defs.find((t) => t.name.toLowerCase() === "bash");
  const shellInput = (cmd) => {
    const input = { command: cmd };
    const props = bash?.input_schema?.properties ?? {};
    for (const r of bash?.input_schema?.required ?? []) {
      if (input[r] !== undefined) continue;
      const t = props[r]?.type;
      input[r] = t === "number" || t === "integer" ? 30000 : t === "boolean" ? false : t === "array" ? [] : r === "description" ? "probe" : "";
    }
    return input;
  };
  const wanted = [...lastUserText(body).matchAll(MARKER)]
    .filter((m) => m[1] === "bash" || m[1] === "read")
    .map((m) => (m[1] === "bash" ? { name: bash?.name, input: shellInput(m[2]) } : { name: "Read", input: { file_path: m[2] } }))
    .filter((c) => c.name && tools.includes(c.name));
  const done = resultsSincePrompt(body);
  if (done < wanted.length) return { kind: "tool", calls: [wanted[done]] };
  return { kind: "text", text: done ? `done after ${done} tool calls` : "fake reply" };
}

const sse = (res, type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

function messageFor(reply, model) {
  const content = reply.kind === "tool" ? reply.calls.map((c) => ({ type: "tool_use", id: id("toolu"), name: c.name, input: c.input })) : [{ type: "text", text: reply.text ?? "ok" }];
  return { id: id("msg"), type: "message", role: "assistant", model, content, stop_reason: reply.kind === "tool" ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 1200, output_tokens: 20 } };
}

function streamMessage(res, reply, model) {
  const msg = messageFor(reply, model);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "request-id": id("req") });
  sse(res, "message_start", { message: { ...msg, content: [], stop_reason: null, usage: { input_tokens: msg.usage.input_tokens, output_tokens: 1 } } });
  msg.content.forEach((block, index) => {
    if (block.type === "text") {
      sse(res, "content_block_start", { index, content_block: { type: "text", text: "" } });
      sse(res, "content_block_delta", { index, delta: { type: "text_delta", text: block.text } });
    } else {
      sse(res, "content_block_start", { index, content_block: { ...block, input: {} } });
      sse(res, "content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    sse(res, "content_block_stop", { index });
  });
  sse(res, "message_delta", { delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: { output_tokens: msg.usage.output_tokens } });
  sse(res, "message_stop", {});
  res.end();
}

function errorJson(res, status, type, message = "fake error") {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

/** Starts the fake. `reply(body, entry)` replaces the default script. */
export async function startFakeAnthropic({ port = 0, log = null, reply: baseReply = defaultReply } = {}) {
  const requests = [];
  const queue = [];
  let n = 0;
  const record = (entry) => {
    requests.push(entry);
    if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const m = url.pathname.match(/^(.*)\/v1\/messages(\/count_tokens)?$/);
    const entry = {
      at: new Date().toISOString(),
      n: ++n,
      method: req.method,
      path: url.pathname,
      prefix: m ? m[1] : null,
      headers: Object.keys(req.headers).map((h) => h.toLowerCase()).sort(),
      credential: req.headers.authorization?.startsWith("Bearer ") ? "bearer" : req.headers["x-api-key"] ? "x-api-key" : "none",
    };
    if (!m || req.method !== "POST") {
      entry.status = 404;
      record(entry);
      return errorJson(res, 404, "not_found_error");
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      entry.status = 400;
      record(entry);
      return errorJson(res, 400, "invalid_request_error", "invalid json");
    }
    Object.assign(entry, describeBody(body));
    if (m[2]) {
      entry.status = 200;
      record(entry);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ input_tokens: 1200 }));
    }
    const next = queue.shift();
    const r = next === undefined ? await baseReply(body, entry) : typeof next === "function" ? await next(body, entry) : next;
    entry.reply = r.kind;
    if (r.kind === "status") {
      entry.status = r.status;
      record(entry);
      return errorJson(res, r.status, r.type ?? "api_error", r.message);
    }
    entry.status = 200;
    record(entry);
    const model = typeof body?.model === "string" ? body.model : "fake";
    if (body?.stream === true) return streamMessage(res, r, model);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(messageFor(r, model)));
  });
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  const actual = server.address().port;
  return {
    url: `http://127.0.0.1:${actual}`,
    port: actual,
    requests,
    script: (...replies) => queue.push(...replies.flat()),
    close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { parseArgs } = await import("node:util");
  const { values } = parseArgs({ options: { port: { type: "string", default: "0" }, log: { type: "string" } } });
  const fake = await startFakeAnthropic({ port: Number(values.port), log: values.log ?? null });
  console.log(`LISTENING ${fake.port}`);
}
