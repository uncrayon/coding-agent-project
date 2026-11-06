#!/usr/bin/env node
// P0 row 12's stand-in for scripts/egress-relay.mjs: GET /<encoded https URL> on 127.0.0.1 is fetched
// through HTTPS_PROXY (run with NODE_USE_ENV_PROXY=1) and answered with the upstream status and body.
import { createServer } from "node:http";

const server = createServer(async (req, res) => {
  let target;
  try {
    target = new URL(decodeURIComponent(req.url.slice(1)));
  } catch {
    return res.writeHead(400).end("bad target\n");
  }
  if (target.protocol !== "https:") return res.writeHead(400).end("https only\n");
  try {
    const r = await fetch(target, { method: req.method });
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "text/plain" }).end(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    res.writeHead(502).end(`relay: ${e.cause?.code ?? e.message}\n`);
  }
});
server.listen(0, "127.0.0.1", () => console.log(`LISTENING ${server.address().port}`));
