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
