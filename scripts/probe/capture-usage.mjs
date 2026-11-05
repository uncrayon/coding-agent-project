#!/usr/bin/env node
// Six tiny DeepSeek calls (three wires, JSON body and SSE stream) whose response bodies become the
// gateway's usage fixtures in apps/node/tests/fixtures/gateway/. Only bodies are saved, never a
// header. Existing fixtures are kept (no call); delete one to recapture it. Run with
// NODE_USE_ENV_PROXY=1 so the egress proxy adds the key.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "../..");
const dir = join(root, "apps/node/tests/fixtures/gateway");
const MODEL = "deepseek-flash";
const PROMPT = "Reply with the single word ok.";

const CALLS = [
  { wire: "anthropic_messages", url: "https://api.deepseek.com/anthropic/v1/messages", headers: { "anthropic-version": "2023-06-01" }, body: { model: MODEL, max_tokens: 64, messages: [{ role: "user", content: PROMPT }] } },
  { wire: "openai_responses", url: "https://api.deepseek.com/responses", headers: {}, body: { model: MODEL, max_output_tokens: 64, input: PROMPT } },
  { wire: "openai_chat", url: "https://api.deepseek.com/chat/completions", headers: {}, body: { model: MODEL, max_tokens: 64, messages: [{ role: "user", content: PROMPT }] } },
];

const LEAKS = [/proxy-injected/i, /authorization/i, /bearer\s/i, /x-api-key/i, /\bsk-[A-Za-z0-9]/, /set-cookie/i];

mkdirSync(dir, { recursive: true });
let calls = 0;
let saved = 0;
let leaks = 0;
for (const c of CALLS) {
  for (const stream of [false, true]) {
    const file = join(dir, `${c.wire}-${stream ? "sse.txt" : "json.json"}`);
    if (!existsSync(file)) {
      const body = { ...c.body, stream, ...(stream && c.wire === "openai_chat" ? { stream_options: { include_usage: true } } : {}) };
      const res = await fetch(c.url, { method: "POST", headers: { "content-type": "application/json", "accept-encoding": "identity", ...c.headers }, body: JSON.stringify(body) });
      calls++;
      const text = await res.text();
      if (res.status !== 200) {
        console.log(`CAPTURE ${c.wire} stream=${stream} status=${res.status} ${text.slice(0, 200)}`);
        continue;
      }
      writeFileSync(file, text);
    }
    const text = readFileSync(file, "utf8");
    const hits = LEAKS.filter((re) => re.test(text)).length;
    leaks += hits;
    saved++;
    console.log(`CAPTURE ${c.wire} stream=${stream} bytes=${text.length} file=${file.slice(root.length + 1)}`);
  }
}
console.log(`CAPTURED ${saved} fixtures (${leaks} header values) with ${calls} new calls`);
process.exit(saved === 6 && leaks === 0 ? 0 : 1);
