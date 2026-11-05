#!/usr/bin/env node
// P0's stand-in for the gateway: a loopback pass-through to DeepSeek that records what each harness
// sends. `/anthropic/*` goes to https://api.deepseek.com/anthropic/*, `/openai/v1/*` to
// https://api.deepseek.com/*. Each request appends one JSON line to --log with the method, path,
// header *names*, any upgrade attempt, the model, effort fields, tool names and types, the upstream
// status, the served model and every usage object seen. It never writes a header value or a request
// body. Inbound auth is dropped; the egress proxy adds the DeepSeek key (run with NODE_USE_ENV_PROXY=1).
//
//   record-proxy.mjs --log <file> [--port <n>] [--dry] [--dump-instructions <file>]   prints `LISTENING <port>`
//
// --dump-instructions writes the last OpenAI Responses `instructions` text seen, or the first text
// part of the first developer message when there is none (the harness's own system prompt, no user data) so a probe can compare a harness's prompt across configs.
//
// --dry answers every POST with 503 and never calls upstream: the effort sweep reads the request's
// effort field without spending a token.
import { createHash } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const { values: opt } = parseArgs({ options: { log: { type: "string" }, port: { type: "string", default: "0" }, dry: { type: "boolean", default: false }, "dump-instructions": { type: "string" } } });
const UPSTREAM = "https://api.deepseek.com";
const FORWARD = new Set(["content-type", "accept", "anthropic-version", "anthropic-beta", "openai-beta", "user-agent", "idempotency-key"]);

const record = (entry) => opt.log && appendFileSync(opt.log, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);

function upstreamUrl(path) {
  if (path.startsWith("/anthropic/")) return UPSTREAM + path;
  if (path.startsWith("/openai/v1/")) return UPSTREAM + path.slice("/openai/v1".length);
  return null;
}

const get = (obj, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
const EFFORT_PATHS = ["output_config.effort", "thinking.type", "thinking.budget_tokens", "reasoning.effort", "reasoning_effort", "reasoning.summary"];

function describeRequest(body) {
  if (!body || typeof body !== "object") return {};
  const effort = {};
  for (const p of EFFORT_PATHS) if (get(body, p) !== undefined) effort[p] = get(body, p);
  const flat = (list, ns) =>
    (Array.isArray(list) ? list : []).flatMap((t) => [
      { type: t.type ?? "custom", name: `${ns}${t.name ?? t.function?.name ?? ""}` || null },
      ...(Array.isArray(t.tools) ? flat(t.tools, `${ns}${t.name ?? ""}/`) : []),
    ]);
  const tools = flat(body.tools, "");
  const firstDev = Array.isArray(body.input) ? body.input.find((i) => i?.role === "developer" || i?.role === "system") : null;
  const devText = Array.isArray(firstDev?.content) ? firstDev.content.find((c) => typeof c?.text === "string")?.text : null;
  const instructions = typeof body.instructions === "string" ? body.instructions : (devText ?? null);
  const keys = Object.keys(body).sort();
  if (instructions && opt["dump-instructions"]) writeFileSync(opt["dump-instructions"], instructions);
  return {
    model: body.model ?? null,
    stream: body.stream === true,
    effort,
    tools,
    max_tokens: body.max_tokens ?? body.max_output_tokens ?? null,
    instructions_sha256: instructions === null ? null : createHash("sha256").update(instructions).digest("hex"),
    body_keys: keys,
  };
}

/** Usage objects and the served model from a JSON body or SSE events, each tagged with where it was. */
function readUsage(text, isSse) {
  const usage = [];
  let served = null;
  const visit = (obj, at) => {
    if (!obj || typeof obj !== "object") return;
    const pairs = [
      ["usage", obj.usage],
      ["message.usage", obj.message?.usage],
      ["response.usage", obj.response?.usage],
    ];
    for (const [p, u] of pairs) if (u) usage.push({ at: at ? `${at}.${p}` : p, usage: u });
    served = obj.model ?? obj.message?.model ?? obj.response?.model ?? served;
  };
  if (!isSse) {
    try {
      visit(JSON.parse(text), "");
    } catch {}
    return { usage, served };
  }
  for (const block of text.split(/\r?\n\r?\n/)) {
    const event = block.match(/^event: ?(.*)$/m)?.[1];
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
    if (!data || data === "[DONE]") continue;
    try {
      const obj = JSON.parse(data);
      visit(obj, event ?? obj.type ?? "chunk");
    } catch {}
  }
  return { usage, served };
}

/** Which header carried the probe's session token, compared by SHA-256 so no value is ever written. */
function authCarrier(headers) {
  const want = process.env.PROBE_TOKEN_SHA256;
  const hash = (v) => createHash("sha256").update(v).digest("hex");
  const bearer = /^Bearer (.+)$/i.exec(headers.authorization ?? "")?.[1];
  if (bearer !== undefined) return hash(bearer) === want ? "authorization-bearer" : "authorization-mismatch";
  if (headers["x-api-key"] !== undefined) return hash(headers["x-api-key"]) === want ? "x-api-key" : "x-api-key-mismatch";
  return "none";
}

const server = createServer(async (req, res) => {
  const started = Date.now();
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  let parsed = null;
  try {
    parsed = raw.length ? JSON.parse(raw.toString("utf8")) : null;
  } catch {}
  const base = {
    auth: authCarrier(req.headers),
    method: req.method,
    path: req.url,
    header_names: Object.keys(req.headers).sort(),
    request_bytes: raw.length,
    ...describeRequest(parsed),
  };
  const url = upstreamUrl(req.url ?? "");
  if (!url) {
    record({ ...base, status: 404, note: "no route" });
    res.writeHead(404).end();
    return;
  }
  if (opt.dry && req.method === "POST") {
    record({ ...base, status: 503, dry: true });
    res.writeHead(503, { "content-type": "application/json" }).end('{"error":{"type":"overloaded_error","message":"probe dry run"}}');
    return;
  }
  const headers = { "accept-encoding": "identity" };
  for (const [k, v] of Object.entries(req.headers)) if (FORWARD.has(k) || k.startsWith("x-stainless-")) headers[k] = v;
  let upstream;
  try {
    upstream = await fetch(url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : raw });
  } catch (e) {
    record({ ...base, status: 0, error: String(e.cause?.code ?? e.message) });
    res.writeHead(502).end();
    return;
  }
  const type = upstream.headers.get("content-type") ?? "";
  res.writeHead(upstream.status, { "content-type": type });
  const seen = [];
  let ttfb = null;
  if (upstream.body) {
    for await (const c of upstream.body) {
      ttfb ??= Date.now() - started;
      seen.push(Buffer.from(c));
      res.write(c);
    }
  }
  res.end();
  const text = Buffer.concat(seen).toString("utf8");
  const { usage, served } = readUsage(text, type.includes("event-stream"));
  record({
    ...base,
    status: upstream.status,
    sse: type.includes("event-stream"),
    served_model: served,
    usage,
    error_type: upstream.status >= 400 ? text.slice(0, 300) : null,
    ttfb_ms: ttfb,
    duration_ms: Date.now() - started,
  });
});

server.on("upgrade", (req, socket) => {
  record({ method: req.method, path: req.url, header_names: Object.keys(req.headers).sort(), upgrade: req.headers.upgrade ?? true, status: 501 });
  socket.end("HTTP/1.1 501 Not Implemented\r\nconnection: close\r\n\r\n");
});

server.listen(Number(opt.port), "127.0.0.1", () => console.log(`LISTENING ${server.address().port}`));
