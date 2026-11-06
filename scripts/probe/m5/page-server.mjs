// The remote page for tauri-hello (docs/M5-PLAN.md §5 rows 3 and 5, macOS row M6). GET /remote
// serves a page that POSTs /claim, which sets two probe cookies (`sec`: Secure; HttpOnly;
// SameSite=Strict, as the control plane's device cookie; `plain`: HttpOnly; SameSite=Strict), then
// GETs /whoami. It listens on --host and on ::1 (so `localhost` reaches it either way). Every request appends {path, host, cookie} to --log. The cookie values are random
// probe values, not credentials.
//
//   page-server.mjs --log <file> [--port <n>] [--host <addr>]   prints `LISTENING <port>`
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const { values: opt } = parseArgs({ options: { log: { type: "string" }, port: { type: "string", default: "0" }, host: { type: "string", default: "127.0.0.1" } } });
const page = (title) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>
<h1 id="title">${title}</h1><p id="out" data-state="loading">loading</p>
<script>
(async () => {
  const out = document.getElementById("out");
  out.dataset.ipc = typeof window.__TAURI_INTERNALS__ === "object" ? "present" : "absent";
  try {
    const before = await (await fetch("/whoami")).text();
    await fetch("/claim", { method: "POST" });
    const after = await (await fetch("/whoami")).text();
    out.dataset.before = before;
    out.dataset.after = after;
    out.dataset.state = "done";
    out.textContent = "done";
  } catch (e) {
    out.dataset.state = "error";
    out.textContent = String(e);
  }
})();
</script></body></html>`;

const handler = (req, res) => {
  const url = new URL(req.url, "http://x");
  appendFileSync(opt.log, `${JSON.stringify({ at: Date.now(), method: req.method, path: url.pathname, host: req.headers.host ?? null, cookie: req.headers.cookie ?? null, ua: req.headers["user-agent"] ?? null })}\n`);
  if (url.pathname === "/remote" || url.pathname === "/nav") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(url.pathname.slice(1)));
  } else if (url.pathname === "/claim" && req.method === "POST") {
    const v = randomBytes(8).toString("hex");
    res.writeHead(204, { "set-cookie": [`sec=s${v}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=86400`, `plain=p${v}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`] }).end();
  } else if (url.pathname === "/whoami") {
    const jar = Object.fromEntries((req.headers.cookie ?? "").split(";").map((c) => c.trim().split("=")).filter((p) => p[0]));
    res.writeHead(200, { "content-type": "text/plain" }).end(`sec=${jar.sec ? "yes" : "no"},plain=${jar.plain ? "yes" : "no"}`);
  } else {
    res.writeHead(404).end();
  }
};
const server = createServer(handler);
server.listen(Number(opt.port), opt.host, () => {
  const port = server.address().port;
  const v6 = createServer(handler);
  v6.on("error", () => console.log(`LISTENING ${port}`));
  v6.listen(port, "::1", () => console.log(`LISTENING ${port}`));
});
