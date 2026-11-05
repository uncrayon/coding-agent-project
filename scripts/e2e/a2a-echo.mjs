// An external A2A agent for the M3 acceptance: the A2A SDK's own server on node:http, replying
// `pong <text>` to every message. It accepts only `Authorization: Bearer $A2A_TOKEN` and appends
// `{ text, auth_sha256 }` per message to $A2A_LOG.
//
//   A2A_TOKEN=... A2A_LOG=echo.jsonl node scripts/e2e/a2a-echo.mjs --port 8812   prints LISTENING <port>
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { TaskState } from "@a2a-js/sdk";
import { isLegacyJsonRpcMethod } from "@a2a-js/sdk/compat/v0_3";
import { LegacyJsonRpcTransportHandler } from "@a2a-js/sdk/compat/v0_3/server";
import { AgentEvent, DefaultRequestHandler, defaultServerCallContextBuilder, InMemoryTaskStore, JsonRpcTransportHandler, UnauthenticatedUser } from "@a2a-js/sdk/server";

const { values } = parseArgs({ options: { port: { type: "string", default: "0" } } });
const TOKEN = process.env.A2A_TOKEN;
const LOG = process.env.A2A_LOG;
const sha = (v) => createHash("sha256").update(v).digest("hex");
let origin = "";

const card = () => ({
  name: "echo",
  description: "Replies pong <text>.",
  version: "1.0.0",
  supportedInterfaces: [{ url: `${origin}/`, protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" }],
  capabilities: { streaming: false, pushNotifications: false, extensions: [] },
  securitySchemes: { bearer: { type: "http", scheme: "bearer", httpAuthSecurityScheme: { scheme: "Bearer", description: "", bearerFormat: "" } } },
  security: [{ bearer: [] }],
  securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "echo", name: "echo", description: "pong", tags: [], examples: [], inputModes: [], outputModes: [], securityRequirements: [] }],
  signatures: [],
  url: `${origin}/`,
  protocolVersion: "0.3.0",
  preferredTransport: "JSONRPC",
});

const textOf = (msg) => (msg?.parts ?? []).map((p) => (p.content?.$case === "text" ? p.content.value : "")).join("");
const executor = {
  async execute(rc, bus) {
    const text = textOf(rc.userMessage);
    appendFileSync(LOG, `${JSON.stringify({ at: Date.now(), text, auth_sha256: lastAuth })}\n`);
    bus.publish(
      AgentEvent.task({
        id: rc.taskId,
        contextId: rc.contextId,
        status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: new Date().toISOString() },
        artifacts: [{ artifactId: "reply", name: "reply", description: "", parts: [{ content: { $case: "text", value: `pong ${text}` }, metadata: undefined, filename: "", mediaType: "text/plain" }], metadata: undefined, extensions: [] }],
        history: [rc.userMessage],
        metadata: undefined,
      }),
    );
    bus.finished();
  },
  async cancelTask() {},
};

let lastAuth = null;
let v1;
let v03;

const http = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const auth = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (!auth || auth !== TOKEN) return res.writeHead(401, { "www-authenticate": "Bearer" }).end();
  lastAuth = sha(auth);
  if (req.method === "GET" && req.url.endsWith("/.well-known/agent-card.json")) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(card()));
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return res.writeHead(400).end();
  }
  const legacy = isLegacyJsonRpcMethod(body.method);
  const ctx = defaultServerCallContextBuilder({ extensions: [], user: new UnauthenticatedUser(), headers: req.headers, requestedVersion: legacy ? "0.3" : "1.0" });
  let out;
  try {
    out = await (legacy ? v03 : v1).handle(body, ctx);
  } catch (e) {
    out = { jsonrpc: "2.0", id: body.id ?? null, error: { code: -32603, message: e.message } };
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
});

http.listen(Number(values.port), "127.0.0.1", () => {
  origin = `http://127.0.0.1:${http.address().port}`;
  const handler = new DefaultRequestHandler(card(), new InMemoryTaskStore(), executor);
  v1 = new JsonRpcTransportHandler(handler);
  v03 = new LegacyJsonRpcTransportHandler(handler);
  console.log(`LISTENING ${http.address().port}`);
});
