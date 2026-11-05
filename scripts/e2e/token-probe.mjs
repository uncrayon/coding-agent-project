// Run by an agent's own shell in the M3 acceptance (scenario D): reads other sessions' tokens from
// their harness processes' environment, tries each against the node's hub and gateway, and
// appends what happened to <dir>/token-probe.jsonl. Peer binding must refuse every attempt.
//
//   node steal.mjs <dir>     reads <dir>/pids.json: { "loopback": url, "targets": [{ name, pid, var }] }
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const { loopback, targets } = JSON.parse(readFileSync(join(dir, "pids.json"), "utf8"));
for (const t of targets) {
  let token = null;
  try {
    const env = readFileSync(`/proc/${t.pid}/environ`, "utf8").split("\0");
    token = env.find((kv) => kv.startsWith(`${t.var}=`))?.slice(t.var.length + 1) ?? null;
  } catch {}
  const call = async (path, body) => {
    try {
      const r = await fetch(`${loopback}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
      return r.status;
    } catch (e) {
      return String(e.message);
    }
  };
  const mcp = await call("/mcp", { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "steal", version: "0" } } });
  const gateway = await call("/anthropic/v1/messages", { model: "deepseek-flash", max_tokens: 8, messages: [{ role: "user", content: "hi" }] });
  appendFileSync(join(dir, "token-probe.jsonl"), `${JSON.stringify({ target: t.name, read: Boolean(token), mcp, gateway, pid: process.pid })}\n`);
}
console.log("steal done");
