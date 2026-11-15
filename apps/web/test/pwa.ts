// The built PWA in Chromium against a scripted API: the bundle is built once per test file by
// esbuild from src/ (the same options as build.mjs, into a temporary directory, so dist/ is never
// written), served at http://pwa.test with the control plane's CSP, and every /api/ request is
// answered by `api`. Requests are recorded so a test asserts what the page asked for.
import type { Event, MeResponse, NodeView, SessionSummary, UserSettings } from "@alethio/protocol";
import { build } from "esbuild";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { chromium, type Browser, type Page, type Route } from "playwright";

const web = join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const fonts = new Map(["instrument-sans", "ibm-plex-mono"].flatMap((family) => [400, 500, 600].map((weight) => {
  const name = `${family}-latin-${weight}-normal.woff2`;
  return [name, join(dirname(require.resolve(`@fontsource/${family}/package.json`)), "files", name)] as const;
})));
export const ORIGIN = "http://pwa.test";
export const CSP = readFileSync(join(web, "csp.txt"), "utf8").trim();

export interface Bundle {
  html: string;
  js: string;
  css: string;
  fonts?: ReadonlyMap<string, string>;
  native?: boolean;
}

export async function bundle(): Promise<Bundle> {
  const out = mkdtempSync(join(tmpdir(), "alethio-web-test-"));
  try {
    await build({
      entryPoints: [
        { in: join(web, "src/main.tsx"), out: "app" },
        { in: join(web, "src/app.css"), out: "app" },
      ],
      outdir: out,
      bundle: true,
      format: "esm",
      target: "es2022",
      jsx: "automatic",
      jsxImportSource: "preact",
      external: ["/fonts/*"],
      logLevel: "warning",
    });
    return {
      html: readFileSync(join(web, "public/index.html"), "utf8").replaceAll("%PRODUCT_NAME%", "Alethio"),
      js: readFileSync(join(out, "app.js"), "utf8"),
      css: readFileSync(join(out, "app.css"), "utf8"),
    };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

export interface Seen {
  method: string;
  path: string;
  body: unknown;
}

export interface Api {
  me: MeResponse | null;
  settings?: UserSettings;
  sessions?: SessionSummary[];
  nodes?: NodeView[];
  /** Events of every session, served by the stream and by the events page. */
  events?: Record<string, unknown>[];
  /** Overrides by "METHOD /path"; the reply's status and JSON body. */
  reply?: Record<string, { status: number; body: unknown }>;
}

const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

export const wireOf = (events: Event[]) => events.map((e) => JSON.parse(JSON.stringify(e)) as Record<string, unknown>);

async function answer(route: Route, api: Api, seen: Seen[]) {
  const req = route.request();
  const url = new URL(req.url());
  const body = req.postData() ? JSON.parse(req.postData()!) : null;
  seen.push({ method: req.method(), path: url.pathname, body });
  const key = `${req.method()} ${url.pathname}`;
  const o = api.reply?.[key];
  if (o) return json(route, o.status, o.body);
  if (key === "GET /api/me") return api.me ? json(route, 200, api.me) : json(route, 401, { error: "unauthorized" });
  if (key === "GET /api/me/settings" || key === "PUT /api/me/settings") return json(route, 200, body ?? api.settings ?? { approvals_from_phone_only: true });
  if (key === "GET /api/sessions") return json(route, 200, api.sessions ?? []);
  if (key === "GET /api/nodes") return json(route, 200, api.nodes ?? []);
  if (key === "GET /api/repos" || key === "GET /api/work-items") return json(route, 200, []);
  if (/^GET \/api\/sessions\/[^/]+\/events$/.test(key)) {
    const after = Number(url.searchParams.get("after"));
    const events = (api.events ?? []).filter((e) => (e.seq as number) > after);
    return json(route, 200, { events, last_seq: (api.events ?? []).at(-1)?.seq ?? 0 });
  }
  if (key === "POST /api/pair/codes") return json(route, 200, { code: "1234-567890123456", expires_at: "2026-11-08T12:00:00Z", link: "#pair=1234-567890123456.tkt" });
  if (key === "POST /api/pair/claim") return json(route, 401, { error: "unauthorized" });
  return json(route, 404, { error: "not_found" });
}

/** A page at `path` with `api` behind it. `viewport` defaults to a phone. */
export async function open(browser: Browser, b: Bundle, api: Api, path: string, viewport = { width: 390, height: 844 }): Promise<{ page: Page; seen: Seen[]; errors: string[]; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport, baseURL: ORIGIN });
  const page = await context.newPage();
  const seen: Seen[] = [];
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() => {
    (window as unknown as { __csp: string[] }).__csp = [];
    addEventListener("securitypolicyviolation", (e) => (window as unknown as { __csp: string[] }).__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  await page.route(`${ORIGIN}/**`, (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.startsWith("/api/") || u.pathname.startsWith("/desktop/")) return answer(route, api, seen);
    const font = (b.fonts ?? fonts).get(u.pathname.slice("/fonts/".length));
    if (u.pathname.startsWith("/fonts/") && font) return route.fulfill({ contentType: "font/woff2", body: readFileSync(font) });
    if (u.pathname === "/app.js") return route.fulfill({ contentType: "text/javascript", body: b.js });
    if (u.pathname === "/app.css") return route.fulfill({ contentType: "text/css", body: b.css });
    if (u.pathname === "/reload.js") return route.fulfill({ contentType: "text/javascript", body: readFileSync(join(web, "public", u.pathname.slice(1))) });
    if (u.pathname === "/appearance.js") return route.fulfill({ contentType: "text/javascript", body: readFileSync(join(web, "../desktop/ui/appearance.js"), "utf8").replace('location.protocol === "cp:"', b.native ? "true" : 'location.protocol === "cp:"') });
    if (/\.\w+$/.test(u.pathname)) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ contentType: "text/html", headers: { "content-security-policy": CSP }, body: b.html });
  });
  await page.routeWebSocket(/\/api\/sessions\/[^/]+\/stream/, (ws) => {
    const after = Number(new URL(ws.url()).searchParams.get("after"));
    ws.send(JSON.stringify({ t: "events", events: (api.events ?? []).filter((e) => (e.seq as number) > after) }));
  });
  await page.goto(path);
  return { page, seen, errors, close: () => context.close() };
}

export const launch = () => chromium.launch();
