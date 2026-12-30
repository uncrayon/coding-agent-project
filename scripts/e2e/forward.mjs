#!/usr/bin/env node
// Node 2's only egress (docs/M4-PLAN.md §2, §3): a CONNECT-only forwarder on the Docker bridge address.
// It tunnels CONNECT to the allowlisted host:port pairs, through the upstream proxy when one is given
// (a cloud session's) and straight to the target otherwise, answers 403 to any other CONNECT target
// and 405 to any request that is not CONNECT.
//
//   forward.mjs --listen 172.17.0.1:8823 [--upstream http://127.0.0.1:34841] [--allow h:443,h2:443]   prints `LISTENING <host>:<port>`
//   forward.mjs --self-test
import { connect, createServer as createTcpServer } from "node:net";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { account } from "../../packages/agentctl/src/cmd-deploy.ts";

/** A caller that also needs a Worker of its own adds `<workersHost(name)>:443`. */
export const DEFAULT_ALLOW = ["api.deepseek.com:443"];

/** `name`'s workers.dev host, under the subdomain of the account Cloudflare's API answers for. */
export async function workersHost(name) {
  try {
    return `${name}.${(await account()).subdomain}.workers.dev`;
  } catch (e) {
    throw new Error(`cannot resolve the account's workers.dev subdomain for ${name} (set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, or run without the Cloudflare legs): ${e.message}`, { cause: e });
  }
}

export function startForwarder({ host, port, upstream, allow, log = () => {} }) {
  const up = upstream ? new URL(upstream) : null;
  const allowed = new Set(allow);
  const server = createServer((req, res) => {
    log({ method: req.method, url: req.url, answer: 405 });
    res.writeHead(405, { connection: "close" }).end("CONNECT only\n");
  });
  server.on("connect", (req, client, head) => {
    const target = req.url ?? "";
    if (!allowed.has(target)) {
      log({ method: "CONNECT", target, answer: 403 });
      client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    log({ method: "CONNECT", target, answer: "tunnel" });
    const [th, tp] = [target.slice(0, target.lastIndexOf(":")), Number(target.slice(target.lastIndexOf(":") + 1))];
    const sock = up
      ? connect(Number(up.port || 80), up.hostname, () => {
          sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
          if (head?.length) sock.write(head);
          sock.pipe(client);
          client.pipe(sock);
        })
      : connect(tp, th, () => {
          client.write("HTTP/1.1 200 Connection established\r\n\r\n");
          if (head?.length) sock.write(head);
          sock.pipe(client);
          client.pipe(sock);
        });
    const close = () => (sock.destroy(), client.destroy());
    sock.on("error", close);
    client.on("error", close);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve({ server, port: server.address().port }));
  });
}

function rawRequest(port, text) {
  return new Promise((resolve, reject) => {
    const s = connect(port, "127.0.0.1", () => s.write(text));
    let buf = "";
    s.on("data", (d) => {
      buf += d;
      if (buf.includes("\r\n\r\n")) {
        s.destroy();
        resolve(buf.split("\r\n")[0]);
      }
    });
    s.on("error", reject);
    s.on("end", () => resolve(buf.split("\r\n")[0]));
  });
}

async function selfTest() {
  const seen = [];
  const fakeProxy = createServer((_q, r) => r.writeHead(500).end());
  fakeProxy.on("connect", (req, sock) => {
    seen.push(req.url);
    sock.end("HTTP/1.1 200 Connection established\r\n\r\n");
  });
  await new Promise((r) => fakeProxy.listen(0, "127.0.0.1", r));
  const fwd = await startForwarder({ host: "127.0.0.1", port: 0, upstream: `http://127.0.0.1:${fakeProxy.address().port}`, allow: DEFAULT_ALLOW });
  const ds = await rawRequest(fwd.port, "CONNECT api.deepseek.com:443 HTTP/1.1\r\nHost: api.deepseek.com:443\r\n\r\n");
  const cf = await rawRequest(fwd.port, "CONNECT api.cloudflare.com:443 HTTP/1.1\r\nHost: api.cloudflare.com:443\r\n\r\n");
  const port80 = await rawRequest(fwd.port, "CONNECT api.deepseek.com:80 HTTP/1.1\r\nHost: api.deepseek.com:80\r\n\r\n");
  const get = await rawRequest(fwd.port, "GET http://api.deepseek.com/ HTTP/1.1\r\nHost: api.deepseek.com\r\n\r\n");
  fwd.server.close();
  fakeProxy.close();
  const target = createTcpServer();
  const targetSeen = [];
  target.on("connection", (sock) => sock.on("data", (d) => (targetSeen.push(String(d)), sock.end("pong"))));
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  const direct = await startForwarder({ host: "127.0.0.1", port: 0, upstream: "", allow: [`127.0.0.1:${target.address().port}`] });
  const tunnelled = await new Promise((resolve, reject) => {
    const s = connect(direct.port, "127.0.0.1", () => s.write(`CONNECT 127.0.0.1:${target.address().port} HTTP/1.1\r\n\r\n`));
    let buf = "";
    s.on("data", (d) => {
      buf += d;
      if (buf.includes("\r\n\r\n") && !buf.includes("pong")) s.write("ping");
      if (buf.includes("pong")) (s.destroy(), resolve(buf));
    });
    s.on("error", reject);
  });
  const directOther = await rawRequest(direct.port, "CONNECT api.deepseek.com:443 HTTP/1.1\r\nHost: api.deepseek.com:443\r\n\r\n");
  direct.server.close();
  target.close();
  const fail = [];
  if (!/ 200 /.test(tunnelled) || targetSeen.join("") !== "ping") fail.push(`direct: ${tunnelled.split("\r\n")[0]} target saw ${targetSeen.join("")}`);
  if (!/ 403 /.test(directOther)) fail.push(`direct, not allowlisted: ${directOther}`);
  if (!/ 200 /.test(ds) || seen[0] !== "api.deepseek.com:443") fail.push(`deepseek: ${ds} upstream saw ${seen[0]}`);
  if (!/ 403 /.test(cf)) fail.push(`cloudflare: ${cf}`);
  if (!/ 403 /.test(port80)) fail.push(`deepseek:80: ${port80}`);
  if (!/ 405 /.test(get)) fail.push(`GET: ${get}`);
  if (seen.length !== 1) fail.push(`upstream saw ${seen.join(",")}`);
  if (fail.length) {
    console.log(`FAIL forward: ${fail.join("; ")}`);
    process.exit(1);
  }
  console.log("OK forward: CONNECT api.deepseek.com:443 allowed, api.cloudflare.com:443 403, non-CONNECT 405; direct without an upstream tunnels only the allowlist");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values: opt } = parseArgs({
    options: {
      "self-test": { type: "boolean", default: false },
      listen: { type: "string" },
      upstream: { type: "string", default: process.env.HTTPS_PROXY ?? "" },
      allow: { type: "string", default: DEFAULT_ALLOW.join(",") },
      log: { type: "boolean", default: false },
    },
  });
  if (opt["self-test"]) await selfTest();
  else {
    if (!opt.listen) {
      console.error("usage: forward.mjs --listen <host:port> [--upstream <proxy url>] [--allow h:p,...] | --self-test");
      process.exit(2);
    }
    const [host, port] = [opt.listen.slice(0, opt.listen.lastIndexOf(":")), Number(opt.listen.slice(opt.listen.lastIndexOf(":") + 1))];
    const { port: bound } = await startForwarder({ host, port, upstream: opt.upstream, allow: opt.allow.split(",").filter(Boolean), log: opt.log ? (e) => console.log(JSON.stringify(e)) : undefined });
    console.log(`LISTENING ${host}:${bound}`);
  }
}
