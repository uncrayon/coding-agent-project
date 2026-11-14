import type { NodeCapabilities, NodeId } from "@alethio/protocol";
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { paired, stack, until } from "./lib.ts";

console.log = (...args: unknown[]) => console.error(...args);
const input = createInterface({ input: process.stdin });
let stop = () => {};
const stopped = new Promise<void>((resolve) => { stop = resolve; });
input.on("line", (line) => { if (line === "stop") stop(); });
input.on("close", stop);
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
for (const script of ["../../web/build.mjs", "../build.mjs"]) execFileSync(process.execPath, [resolve(import.meta.dirname, script)], { stdio: ["ignore", 2, 2] });
const s = await stack();
try {
  const p = await paired(s);
  process.stdout.write(`${JSON.stringify({ url: s.url, token: p.token, node: p.node })}\n`);
  const connected = until("real node hello", async () => {
    const rows = (await s.api("/api/nodes", { cookie: p.cookie })).body as { node: NodeId; online: boolean; capabilities: NodeCapabilities | null }[];
    return rows.find((n) => n.node === p.node && n.online && n.capabilities !== null);
  });
  const node = await Promise.race([connected, stopped.then(() => null)]);
  if (node) {
    const model = node.capabilities?.harnesses.find((h) => h.id === "codex")?.logins?.find((l) => l.provider === "openai" && l.state === "signed_in")?.models[0];
    if (!model) throw new Error("the real connector fixture must advertise a signed-in Codex model");
    const created = await s.api("/api/sessions", { cookie: p.cookie, body: {
      client_request_id: "mixed-real-node-root", prompt: "Check project status through a capped API helper", node: p.node, harness: "codex", model,
      source: { kind: "login", provider: "openai" }, api_helpers: { kind: "enabled", max_helper_nanousd: 1_000_000_000 },
      repo: { provider: "node_local", node: p.node, name: "fixture" }, effort: "low", approval_floor: "none", conversation: true,
      limits: { budget: { tokens: 4_000_000, nanousd: 1_000_000_000, wall_ms: 3_600_000 }, max_depth: 3, max_fanout: 8, max_agents: 16, max_pair_rounds: 20, max_turns: 8, send_back_rounds: 1, stuck_after_ms: 300_000, coordination_budget_pct: 10 },
    } });
    if (created.status !== 200) throw new Error(`real-node task creation failed: ${JSON.stringify(created.body)}`);
    process.stdout.write(`${JSON.stringify({ root: created.body.session })}\n`);
    await stopped;
  }
} finally {
  input.close();
  await s.stop();
}
