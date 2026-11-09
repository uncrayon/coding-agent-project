import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { cfRequest } from "../src/cmd-deploy.ts";

test("cfRequest waits out Cloudflare's throttle (429, code 971) and returns the answer", async () => {
  let calls = 0;
  const srv = createServer((_, res) => {
    calls++;
    if (calls <= 2) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: false, errors: [{ code: 971, message: "Please wait and consider throttling your request speed" }] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: true, result: [{ id: "acc" }] }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const r = await cfRequest(`http://127.0.0.1:${(srv.address() as { port: number }).port}/accounts`, 1);
    assert.deepEqual([r.status, r.body.result[0].id, calls], [200, "acc", 3]);
  } finally {
    srv.close();
  }
});

test("cfRequest returns any other error at once", async () => {
  let calls = 0;
  const srv = createServer((_, res) => {
    calls++;
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const r = await cfRequest(`http://127.0.0.1:${(srv.address() as { port: number }).port}/accounts`, 1);
    assert.deepEqual([r.status, calls], [403, 1]);
  } finally {
    srv.close();
  }
});

test("cfRequest sends CLOUDFLARE_API_TOKEN as a bearer token, and nothing for the proxy's placeholder", async () => {
  const seen: (string | undefined)[] = [];
  const srv = createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const before = process.env.CLOUDFLARE_API_TOKEN;
  try {
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/accounts`;
    process.env.CLOUDFLARE_API_TOKEN = "test-token-abc";
    await cfRequest(url, 1);
    process.env.CLOUDFLARE_API_TOKEN = "proxy-injected";
    await cfRequest(url, 1);
    delete process.env.CLOUDFLARE_API_TOKEN;
    await cfRequest(url, 1);
    assert.deepEqual(seen, ["Bearer test-token-abc", undefined, undefined]);
  } finally {
    if (before === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = before;
    srv.close();
  }
});
