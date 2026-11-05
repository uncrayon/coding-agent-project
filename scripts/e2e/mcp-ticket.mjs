#!/usr/bin/env node
// The test MCP server. Tools: `ticket(nonce)` returns `T-<8 hex of HMAC-SHA256(TICKET_SECRET, nonce)>`
// and appends `{nonce, ticket, pid}` to TICKET_LOG; `forbidden()` exists so a policy can deny it;
// `wait(ms)` answers after `ms` milliseconds, so a client can drop a call that is still running.
//
//   mcp-ticket.mjs                         stdio server (what the hub spawns)
//   mcp-ticket.mjs --http [--port <n>]     Streamable HTTP on 127.0.0.1, prints `LISTENING <port>` (P0 only)
//   mcp-ticket.mjs --name canary           appends `{spawned, pid, source}` to CANARY_LOG at start
//   mcp-ticket.mjs --prefix tickets__      exposes `tickets__ticket`, the name the hub would give it
//
// With --http, every JSON-RPC message is appended to MCP_LOG as `{method, protocolVersion, batch,
// header_names}`: header names only, never a header value.
import { createHmac } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const { values: opt } = parseArgs({
  options: {
    http: { type: "boolean", default: false },
    port: { type: "string", default: "0" },
    name: { type: "string", default: "tickets" },
    prefix: { type: "string", default: "" },
  },
});

const appendJson = (file, value) => file && appendFileSync(file, `${JSON.stringify(value)}\n`);

if (opt.name === "canary") {
  appendJson(process.env.CANARY_LOG, { spawned: true, pid: process.pid, source: process.env.CANARY_SOURCE ?? null });
}

const ticketFor = (nonce) =>
  `T-${createHmac("sha256", process.env.TICKET_SECRET ?? "").update(nonce).digest("hex").slice(0, 8)}`;

const TOOLS = [
  {
    name: `${opt.prefix}ticket`,
    description: "Issue the ticket for a nonce.",
    inputSchema: { type: "object", properties: { nonce: { type: "string" } }, required: ["nonce"] },
  },
  {
    name: `${opt.prefix}forbidden`,
    description: "A tool that policy should deny.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: `${opt.prefix}wait`,
    description: "Answer after ms milliseconds.",
    inputSchema: { type: "object", properties: { ms: { type: "number" } } },
  },
];

function newServer() {
  const server = new Server({ name: opt.name, version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const tool = params.name.slice(opt.prefix.length);
    if (tool === "ticket") {
      const nonce = String(params.arguments?.nonce ?? "");
      const ticket = ticketFor(nonce);
      appendJson(process.env.TICKET_LOG, { nonce, ticket, pid: process.pid });
      return { content: [{ type: "text", text: ticket }] };
    }
    if (tool === "forbidden") return { content: [{ type: "text", text: "forbidden ran" }] };
    if (tool === "wait") {
      await new Promise((r) => setTimeout(r, Number(params.arguments?.ms ?? 0)));
      return { content: [{ type: "text", text: "waited" }] };
    }
    return { isError: true, content: [{ type: "text", text: `unknown tool ${params.name}` }] };
  });
  return server;
}

if (!opt.http) {
  await newServer().connect(new StdioServerTransport());
} else {
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString("utf8");
    let body;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    const messages = Array.isArray(body) ? body : body ? [body] : [];
    for (const m of messages.length ? messages : [{}]) {
      appendJson(process.env.MCP_LOG, {
        at: new Date().toISOString(),
        http_method: req.method,
        method: m.method ?? null,
        protocolVersion: m.params?.protocolVersion ?? null,
        tool: m.method === "tools/call" ? m.params?.name ?? null : null,
        batch: Array.isArray(body),
        header_names: Object.keys(req.headers).sort(),
      });
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = newServer();
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  http.listen(Number(opt.port), "127.0.0.1", () => console.log(`LISTENING ${http.address().port}`));
}
