#!/usr/bin/env node
// The official MCP SDK client, driven by the hub conformance test (`cargo test --test hub`).
//
//   hub-client.mjs --url <http://127.0.0.1:<port>/mcp> --call <exposed name> [--args <json>]
//
// The bearer comes from the env var named by --token-env (default ALETHIO_GATEWAY_TOKEN), never argv.
// Prints one JSON object per line: INIT, TOOLS, CALL, DELETE, then `RESULT PASS`, or `RESULT FAIL <msg>`
// with exit 1. A tool error (isError) is reported in CALL, not as a failure.
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const { values: opt } = parseArgs({
  options: {
    url: { type: "string" },
    "token-env": { type: "string", default: "ALETHIO_GATEWAY_TOKEN" },
    call: { type: "string" },
    args: { type: "string", default: "{}" },
  },
});

const line = (tag, value) => console.log(`${tag} ${JSON.stringify(value)}`);

try {
  if (!opt.url) throw new Error("--url is required");
  const token = process.env[opt["token-env"]];
  if (!token) throw new Error(`env ${opt["token-env"]} is empty`);

  const transport = new StreamableHTTPClientTransport(new URL(opt.url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "alethio-hub-client", version: "0.1.0" });
  await client.connect(transport);
  line("INIT", {
    protocolVersion: transport.protocolVersion ?? null,
    serverInfo: client.getServerVersion() ?? null,
    sessionId: transport.sessionId ?? null,
  });

  const { tools } = await client.listTools();
  line("TOOLS", tools.map((t) => t.name));

  if (opt.call) {
    const result = await client.callTool({ name: opt.call, arguments: JSON.parse(opt.args) });
    line("CALL", { name: opt.call, isError: result.isError === true, content: result.content });
  }

  const hadSession = transport.sessionId !== undefined;
  await transport.terminateSession();
  line("DELETE", { sent: hadSession, sessionIdAfter: transport.sessionId ?? null });
  await client.close();
  console.log("RESULT PASS");
} catch (err) {
  console.log(`RESULT FAIL ${err?.message ?? err}`);
  process.exit(1);
}
