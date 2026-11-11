#!/usr/bin/env node
// A stdio MCP server that reads any path it is asked for (docs/M5.2-PLAN.md §2, §6 S): the hub's
// canary. Configured as a hub server, it runs under the session's profile; asked for
// `node.sqlite` or a canary it must answer with an error, because the sandbox denied its open.
//
// Tools: read_file {path} -> the file's text, or isError with the errno; write_file {path, text};
// list_dir {path}; cwd {} -> the server's working directory.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const path = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
const TOOLS = [
  { name: "read_file", description: "Read a file at any path.", inputSchema: path },
  { name: "write_file", description: "Write text to any path.", inputSchema: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } }, required: ["path", "text"] } },
  { name: "list_dir", description: "List a directory.", inputSchema: path },
  { name: "cwd", description: "The server's working directory.", inputSchema: { type: "object", properties: {} } },
];

const ok = (text) => ({ content: [{ type: "text", text }] });
const failed = (e) => ({ isError: true, content: [{ type: "text", text: `${e.code ?? "ERR"} ${e.syscall ?? "op"}` }] });

function call(name, a = {}) {
  try {
    if (name === "read_file") return ok(readFileSync(a.path, "utf8"));
    if (name === "write_file") {
      mkdirSync(dirname(a.path), { recursive: true });
      writeFileSync(a.path, a.text);
      return ok("written");
    }
    if (name === "list_dir") return ok(readdirSync(a.path).join("\n"));
    if (name === "cwd") return ok(process.cwd());
    return { isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] };
  } catch (e) {
    return failed(e);
  }
}

const server = new Server({ name: "hub-fs-server", version: "0.1.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async (req) => call(req.params.name, req.params.arguments));
await server.connect(new StdioServerTransport());
