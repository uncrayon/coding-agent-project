// P0 (docs/M3-PLAN.md §5): the A2A SDK 1.3.0 wire, from its own server and clients on loopback.
// The server runs on node:http alone (no express), routes JSON-RPC by method family (v1.0 names and
// v0.3 names are disjoint), and records every request and response body. One card carries the v1.0
// fields plus v0.3's url, protocolVersion and preferredTransport; both SDK clients read it.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function probeA2a({ sdkRoot, logDir }) {
  const imp = (sub) => import(pathToFileURL(join(sdkRoot, "node_modules/@a2a-js/sdk/dist", sub, "index.js")).href);
  const core = await import(pathToFileURL(join(sdkRoot, "node_modules/@a2a-js/sdk/dist/index.js")).href);
  const server = await imp("server");
  const client = await imp("client");
  const compat = await imp("compat/v0_3");
  const compatServer = await imp("compat/v0_3/server");
  const compatClient = await imp("compat/v0_3/client");
  const sdkVersion = JSON.parse(await (await import("node:fs/promises")).readFile(join(sdkRoot, "node_modules/@a2a-js/sdk/package.json"), "utf8")).version;

  const wireLog = join(logDir, "a2a-wire.jsonl");
  const log = (entry) => appendFileSync(wireLog, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
  const token = `probe-${randomBytes(8).toString("hex")}`;
  const sha = (v) => createHash("sha256").update(v).digest("hex");
  const seenAuth = [];

  let origin = "";
  const card = () => ({
    name: "probe-echo",
    description: "Replies pong <text>.",
    version: "0.0.1",
    supportedInterfaces: [{ url: `${origin}/a2a/echo`, protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" }],
    capabilities: { streaming: false, pushNotifications: false, extensions: [] },
    securitySchemes: { bearer: { type: "http", scheme: "bearer", httpAuthSecurityScheme: { scheme: "Bearer", description: "", bearerFormat: "" } } },
    security: [{ bearer: [] }],
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{ id: "echo", name: "echo", description: "pong", tags: ["probe"], examples: [], inputModes: [], outputModes: [], securityRequirements: [] }],
    signatures: [],
    url: `${origin}/a2a/echo`,
    protocolVersion: "0.3.0",
    preferredTransport: "JSONRPC",
  });

  const textOf = (msg) => (msg?.parts ?? []).map((p) => (p.content?.$case === "text" ? p.content.value : "")).join("");
  const executor = {
    async execute(rc, bus) {
      const reply = `pong ${textOf(rc.userMessage)}`;
      bus.publish(
        server.AgentEvent.task({
          id: rc.taskId,
          contextId: rc.contextId,
          status: { state: core.TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: new Date().toISOString() },
          artifacts: [{ artifactId: "reply", name: "reply", description: "", parts: [{ content: { $case: "text", value: reply }, metadata: undefined, filename: "", mediaType: "text/plain" }], metadata: undefined, extensions: [] }],
          history: [rc.userMessage],
          metadata: undefined,
        }),
      );
      bus.finished();
    },
    async cancelTask() {},
  };

  const facts = { sdk: sdkVersion, node_http: false, methods: [], v03_methods: [], states: null, part_spelling: null, bearer: false, v03: "fail", card_fields_required: null, notes: [] };
  let handler;
  try {
    handler = new server.DefaultRequestHandler(card(), new server.InMemoryTaskStore(), executor);
  } catch (e) {
    facts.notes.push(`handler: ${e.message}`);
    return facts;
  }
  const v1 = new server.JsonRpcTransportHandler(handler);
  const v03 = new compatServer.LegacyJsonRpcTransportHandler(handler);

  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const auth = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
    seenAuth.push(auth ? sha(auth) === sha(token) : false);
    if (!auth || auth !== token) {
      log({ dir: "in", path: req.url, status: 401 });
      res.writeHead(401, { "www-authenticate": "Bearer" }).end();
      return;
    }
    if (req.method === "GET" && req.url.endsWith("/.well-known/agent-card.json")) {
      const body = JSON.stringify(card());
      log({ dir: "out", path: req.url, card: JSON.parse(body) });
      res.writeHead(200, { "content-type": "application/json" }).end(body);
      return;
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const legacy = compat.isLegacyJsonRpcMethod(body.method);
    log({ dir: "in", path: req.url, family: legacy ? "v0.3" : "v1.0", version_header: req.headers["a2a-version"] ?? null, body });
    const ctx = server.defaultServerCallContextBuilder({ extensions: [], user: new server.UnauthenticatedUser(), headers: req.headers, requestedVersion: legacy ? "0.3" : "1.0" });
    let out;
    try {
      out = await (legacy ? v03 : v1).handle(body, ctx);
    } catch (e) {
      out = { jsonrpc: "2.0", id: body.id ?? null, error: { code: -32603, message: e.message } };
    }
    log({ dir: "out", path: req.url, family: legacy ? "v0.3" : "v1.0", body: out });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${http.address().port}`;
  facts.node_http = true;

  const authFetch = (input, init = {}) => {
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("authorization", `Bearer ${token}`);
    return fetch(input, { ...init, headers });
  };
  const userMessage = (text) => ({
    messageId: randomBytes(8).toString("hex"),
    contextId: "",
    taskId: "",
    role: core.Role.ROLE_USER,
    parts: [{ content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "text/plain" }],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  });
  const send = (text) => ({ tenant: "", message: userMessage(text), configuration: undefined, metadata: undefined });

  try {
    const noAuth = await fetch(`${origin}/a2a/echo/.well-known/agent-card.json`);
    facts.card_401 = noAuth.status === 401;
    const factory = new client.ClientFactory(
      client.ClientFactoryOptions.createFrom(client.ClientFactoryOptions.default, {
        transports: [new client.JsonRpcTransportFactory({ fetchImpl: authFetch })],
        cardResolver: new client.DefaultAgentCardResolver({ fetchImpl: authFetch }),
      }),
    );
    const c1 = await factory.createFromUrl(`${origin}/a2a/echo`);
    const r1 = await c1.sendMessage(send("hello-v1"));
    const taskId = r1.id ?? r1.task?.id;
    const t1 = await c1.getTask({ tenant: "", id: taskId, historyLength: undefined });
    facts.v1_reply = t1.artifacts?.[0]?.parts?.map((p) => p.content?.value).join("") ?? null;
    await c1.cancelTask({ tenant: "", id: taskId, metadata: undefined }).catch((e) => facts.notes.push(`v1 cancel of a completed task: ${e.message}`));
  } catch (e) {
    facts.notes.push(`v1 client: ${e.stack?.split("\n").slice(0, 2).join(" ")}`);
  }

  try {
    const legacyCard = compatClient.isLegacyAgentCard(card());
    facts.superset_card_read_as = legacyCard ? "v0.3" : "v1.0";
    const parsed = compatClient.parseLegacyAgentCard(card());
    facts.v03_card_parse = Array.isArray(parsed.supportedInterfaces) && parsed.supportedInterfaces.length > 0;
    const t = new compatClient.LegacyJsonRpcTransport({ endpoint: card().url, fetchImpl: authFetch });
    const r = await t.sendMessage(send("hello-v03"));
    const id = r.id ?? r.task?.id;
    const got = await t.getTask({ tenant: "", id, historyLength: undefined });
    facts.v03_reply = got.artifacts?.[0]?.parts?.map((p) => p.content?.value).join("") ?? null;
    await t.cancelTask({ tenant: "", id, metadata: undefined }).catch((e) => facts.notes.push(`v0.3 cancel of a completed task: ${e.message}`));
    facts.v03 = facts.v03_reply === "pong hello-v03" && facts.v03_card_parse ? "ok" : "fail";
  } catch (e) {
    facts.notes.push(`v0.3 client: ${e.stack?.split("\n").slice(0, 2).join(" ")}`);
  }

  await new Promise((r) => http.close(r));
  const { readFileSync } = await import("node:fs");
  const wire = readFileSync(wireLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const ins = wire.filter((w) => w.dir === "in" && w.body);
  facts.methods = [...new Set(ins.filter((w) => w.family === "v1.0").map((w) => w.body.method))];
  facts.v03_methods = [...new Set(ins.filter((w) => w.family === "v0.3").map((w) => w.body.method))];
  const outs = wire.filter((w) => w.dir === "out" && w.body);
  const states = new Set();
  const parts = new Set();
  const visit = (o, fam) => {
    if (!o || typeof o !== "object") return;
    if (typeof o.state === "string") states.add(`${fam}:${o.state}`);
    if (Array.isArray(o.parts)) for (const p of o.parts) parts.add(`${fam}:${Object.keys(p).sort().join("+")}`);
    for (const v of Object.values(o)) visit(v, fam);
  };
  for (const w of [...outs, ...ins]) visit(w.body, w.family);
  facts.states = [...states].join(",");
  facts.part_spelling = [...parts].join(",");
  facts.bearer = seenAuth.length > 0 && seenAuth.filter(Boolean).length === seenAuth.length - (facts.card_401 ? 1 : 0);
  facts.v1_ok = facts.v1_reply === "pong hello-v1";
  facts.wire_log = wireLog;
  return facts;
}
