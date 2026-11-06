#!/usr/bin/env node
// Egress for local workerd (docs/M4-PLAN.md §2, P0 row 12): `/<encoded URL>` is forwarded to that
// URL, through HTTPS_PROXY when the process runs with NODE_USE_ENV_PROXY=1. `POST /__gate {open}`
// (loopback only) opens or closes the relay; while closed every forward answers 502 at once, which
// the replication tests use to cut one deployment off from the others.
// Usage: egress-relay.mjs [--port <n>] [--closed]   prints `RELAY <port>` once listening.
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({ options: { port: { type: 'string', default: '0' }, closed: { type: 'boolean', default: false } } });
let open = !opt.closed;
const FORWARD = ['authorization', 'content-type', 'accept'];

const loopback = (addr) => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

const server = createServer(async (req, res) => {
  try {
    if (!loopback(req.socket.remoteAddress)) {
      res.writeHead(403).end('loopback only');
      return;
    }
    if (req.url === '/__gate') {
      if (req.method === 'POST') open = JSON.parse((await body(req)).toString() || '{}').open !== false;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ open }));
      return;
    }
    let target;
    try {
      target = new URL(decodeURIComponent(req.url.slice(1)));
    } catch {
      res.writeHead(400).end('not an encoded URL');
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      res.writeHead(400).end('http or https only');
      return;
    }
    if (!open) {
      await body(req);
      res.writeHead(502).end('gate closed');
      return;
    }
    const headers = Object.fromEntries(FORWARD.filter((h) => req.headers[h]).map((h) => [h, String(req.headers[h])]));
    const payload = req.method === 'GET' || req.method === 'HEAD' ? undefined : await body(req);
    const r = await fetch(target, { method: req.method, headers, body: payload, signal: AbortSignal.timeout(30_000) });
    const out = Buffer.from(await r.arrayBuffer());
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream' }).end(out);
  } catch (e) {
    if (!res.headersSent) res.writeHead(502).end(`relay: ${e.message ?? e}`);
  }
});

server.listen(Number(opt.port), '127.0.0.1', () => console.log(`RELAY ${server.address().port}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
