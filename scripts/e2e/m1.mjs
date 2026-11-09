// M1 acceptance (docs/M1-PLAN.md §6): a phone-sized Chromium drives the PWA served by a real
// workerd; a real alethio-node runs Claude Code on deepseek-flash over ACP. Run it through
// scripts/e2e-m1.sh, which builds first and passes the run dir.
//
//   node scripts/e2e/m1.mjs --run <dir> --node-bin <path> [--only a,a2,r,s,b] [--log]
//
// Prints OBSERVE lines and ends with `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { emptyView, reduceSession } from "../../packages/protocol/ts/src/index.ts";
import { ControlPlane, Node, git, groupMembers, lanAddress, p95, sessionDbFile, sleep, sqlite } from "./lib.mjs";

const { values: opt } = parseArgs({
  options: { run: { type: "string" }, "node-bin": { type: "string" }, only: { type: "string" }, log: { type: "boolean", default: false } },
});
const RUN = opt.run;
const PORT = 8795;
const LAN_PORT = 8796;
const PROMPT = "create hello.txt containing hi";
const MODEL = "deepseek-flash";
const APPROVAL_WAIT_MS = 120_000;
const TERMINAL_WAIT_MS = 180_000;
const TRIES = 3;

const observe = (k, v) => console.log(`OBSERVE ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);

class Inconclusive extends Error {}

/** One scenario try's verdicts. `expect` records a product failure; it never throws. */
class Checks {
  constructor(name) {
    this.name = name;
    this.failures = [];
  }
  expect(what, ok, detail = "") {
    observe(`${this.name}.${what}`, ok ? "ok" : `FAIL ${detail}`.trim());
    if (!ok) this.failures.push(`${what}${detail ? `: ${detail}` : ""}`);
    return ok;
  }
}

const dirs = { cp: join(RUN, "cp"), node: join(RUN, "node"), work: join(RUN, "work"), home: join(RUN, "home") };
for (const d of [dirs.home]) mkdirSync(d, { recursive: true });
const lan = `${lanAddress()}:${LAN_PORT}`;

const enrollEnv = `PATH=${JSON.stringify(process.env.PATH)} HOME=${JSON.stringify(dirs.home)}`;
const cp = new ControlPlane({
  data: dirs.cp,
  port: PORT,
  listen: lan,
  log: opt.log,
  enrollCmd: `env -i ${enrollEnv} ${opt["node-bin"]} enroll --cp http://127.0.0.1:${PORT} --data ${dirs.node} --work-root ${dirs.work} --code-stdin --name laptop --models ${MODEL} --claude-bin ${process.env.CLAUDE_BIN ?? "/opt/node22/bin/claude"}`,
});
const node = new Node({ bin: opt["node-bin"], data: dirs.node, home: dirs.home, log: opt.log });

/** Everything a phone context records: stream frames per session, /events requests, and when each raw row first rendered. */
async function phone(browser, baseURL) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, baseURL });
  await context.addInitScript(() => {
    window.__appear = {};
    window.__reconnecting = 0;
    new MutationObserver(() => {
      for (const r of document.querySelectorAll("[data-testid=raw-event]")) if (!(r.dataset.eid in window.__appear)) window.__appear[r.dataset.eid] = Date.now();
      if (document.querySelector("[data-testid=reconnecting]")) window.__reconnecting++;
    }).observe(document, { subtree: true, childList: true });
  });
  const page = await context.newPage();
  const seen = { eventsGets: 0, frames: new Map(), errors: [] };
  page.on("request", (r) => {
    if (/\/api\/sessions\/[^/]+\/events/.test(new URL(r.url()).pathname)) seen.eventsGets++;
  });
  page.on("pageerror", (e) => seen.errors.push(e.message));
  page.on("websocket", (ws) => {
    const m = new URL(ws.url()).pathname.match(/^\/api\/sessions\/([^/]+)\/stream$/);
    if (!m) return;
    const seqs = seen.frames.get(m[1]) ?? new Set();
    seen.frames.set(m[1], seqs);
    ws.on("framereceived", ({ payload }) => {
      try {
        const f = JSON.parse(String(payload));
        if (f.t === "events") for (const e of f.events) seqs.add(e.seq);
      } catch {}
    });
  });
  return { context, page, seen, baseURL };
}

async function cookie(context) {
  return (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
}

async function api(ph, path, init = {}) {
  const r = await fetch(`${ph.baseURL}${path}`, { ...init, headers: { cookie: await cookie(ph.context), ...init.headers } });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

async function logOf(ph, ulid) {
  const events = [];
  for (let after = 0; ; ) {
    const { status, body } = await api(ph, `/api/sessions/${ulid}/events?after=${after}&limit=1000`);
    if (status !== 200) throw new Error(`GET events ${status}`);
    events.push(...body.events);
    if (!body.events.length || after === body.last_seq) return events;
    after = body.events.at(-1).seq;
    if (after >= body.last_seq) return events;
  }
}

async function pair(ph, code) {
  await ph.page.goto("/");
  await ph.page.getByTestId("pair-code").fill(code);
  await ph.page.getByTestId("pair-submit").click();
  await ph.page.getByTestId("new-task").waitFor();
}

const worktree = (ulid) => join(dirs.work, "worktrees", ulid);
const helloPresent = (ulid) => existsSync(join(worktree(ulid), "hello.txt"));
const pill = (page) => page.locator("[data-testid=session-head] [data-testid=state-pill]").getAttribute("data-state", { timeout: 1000 }).catch(() => null);
const TERMINAL = new Set(["done", "failed", "cancelled"]);

/**
 * Starts a session from the New task sheet and drives it to a terminal state, answering each
 * approval card per `answer` ("allow", "reject" or "stop"). Model-behavior preconditions throw
 * Inconclusive; everything else is the product's to get right.
 */
async function turn(ph, answer, hooks = {}) {
  const { page } = ph;
  await page.goto("/");
  await page.getByTestId("new-task").click();
  await page.getByTestId("prompt").fill(PROMPT);
  await page.getByTestId("new-task-follow-ups").uncheck();
  await page.locator("[data-testid=start]:not([disabled])").click({ timeout: 30_000 });
  await page.waitForURL(/\/s\/[0-9A-Z]{26}$/, { timeout: 15_000 });
  const ulid = page.url().split("/s/")[1];
  const t = { ulid, session: `session:${ulid}`, startedAt: Date.now(), runningAt: null, decisions: [], terminal: null, pgids: [] };
  let lastAction = Date.now();
  for (;;) {
    await hooks.onTick?.(t);
    const state = await pill(page);
    if (state === "running" && !t.runningAt) t.runningAt = Date.now();
    if (state && TERMINAL.has(state)) {
      t.terminal = state;
      break;
    }
    const pending = await page.locator("[data-testid=approval-tray] [data-testid=approval-card][data-pending=true]").evaluateAll((cards) => cards.map((c) => c.dataset.requestId));
    const fresh = pending.filter((id) => !t.decisions.some((d) => d.request_id === id));
    if (fresh.length && answer === "stop" && t.decisions.length) {
      await sleep(100);
      continue;
    }
    for (const request_id of fresh) {
      await hooks.beforeDecide?.(t);
      const pgid = sqlite(node.db(), "SELECT adapter_pgid FROM sessions WHERE session = ?", [t.session])[0]?.adapter_pgid;
      if (pgid) t.pgids.push(pgid);
      const overflow_px = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      t.decisions.push({ request_id, hello_absent: !helloPresent(ulid), overflow_px, at: Date.now() });
      const card = page.locator(`[data-testid=approval-tray] [data-testid=approval-card][data-request-id="${request_id}"]`);
      if (answer === "stop") await page.getByTestId("stop").click();
      else await card.locator(`[data-testid=approval-option][data-option-kind=${answer === "allow" ? "allow_once" : "reject_once"}]`).click({ timeout: 10_000 });
      lastAction = Date.now();
      if (answer === "stop") break;
    }
    const now = Date.now();
    if (!t.decisions.length && t.runningAt && now - t.runningAt > APPROVAL_WAIT_MS) {
      const tools = await page.locator("[data-testid=raw-event][data-type=tool_call]").count();
      if (!tools) throw new Inconclusive(`no tool_call within ${APPROVAL_WAIT_MS / 1000} s of running`);
    }
    if (now - lastAction > TERMINAL_WAIT_MS + (t.decisions.length ? 0 : APPROVAL_WAIT_MS)) {
      t.terminal = `timeout (pill ${state})`;
      break;
    }
    await sleep(100);
  }
  t.endedAt = Date.now();
  return t;
}

/** The DOM's view of one session: raw rows, cards, connection, and first-render times. */
async function dom(page) {
  return page.evaluate(() => ({
    raw: [...document.querySelectorAll("[data-testid=raw-event]")].map((r) => [Number(r.dataset.seq), r.dataset.eid, r.dataset.type]),
    tools: [...document.querySelectorAll("[data-testid=tool-card]")].map((c) => c.dataset.toolCallId),
    approvals: [...document.querySelectorAll("[data-testid=approval-card]")].map((c) => ({ id: c.dataset.requestId, text: c.textContent })),
    reconnects: Number(document.querySelector("[data-testid=session]")?.dataset.reconnects ?? -1),
    conn: document.querySelector("[data-testid=session]")?.dataset.conn,
    reconnectingSeen: window.__reconnecting,
    appear: window.__appear,
  }));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (a) => [...a].sort();
const rowsOf = (log) => log.map((e) => [e.seq, e.eid, e.type]);
const distinct = (log, types, key) => [...new Set(log.filter((e) => types.includes(e.type)).map((e) => e.payload[key]))];
const finalChecks = [];

/** The Scenario A assertions, reused by B. `windows` are downtime intervals the latency skips. */
async function checkCompleted(c, ph, t, me, windows = []) {
  const log = await logOf(ph, t.ulid);
  const d = await dom(ph.page);
  const wt = worktree(t.ulid);
  const approvals = log.filter((e) => e.type === "approval");
  const requests = distinct(log, ["approval_request"], "request_id");

  c.expect("gate", t.decisions.every((x) => x.hello_absent) && helloPresent(t.ulid) && approvals.length > 0 && approvals.every((e) => e.actor.kind === "user" && e.actor.device === me.device),
    JSON.stringify({ decisions: t.decisions, actors: approvals.map((e) => e.actor), me: me.device }));
  const hello = helloPresent(t.ulid) ? readFileSync(join(wt, "hello.txt"), "utf8") : null;
  c.expect("file", hello === "hi" || hello === "hi\n", JSON.stringify(hello));

  const trailer = (k) => git(wt, "log", "-1", `--format=%(trailers:key=${k},valueonly)`);
  const tr = { session: trailer("Agent-Session"), causation: trailer("Causation-Id"), harness: trailer("Harness"), model: trailer("Model") };
  const branch = git(wt, "rev-parse", "--abbrev-ref", "HEAD");
  const head = git(wt, "rev-parse", "HEAD");
  c.expect("commit", tr.session === t.session && tr.harness === "claude-code" && branch === `alethio/${t.ulid}`, JSON.stringify({ ...tr, branch }));

  const last = log.at(-1);
  const ws = log.at(-2);
  const byEid = await api(ph, `/api/sessions/${t.ulid}/events/by-eid/${encodeURIComponent(last?.eid ?? "")}`);
  c.expect("causation",
    last?.type === "status" && last.payload.state === "done" && Boolean(last.payload.stop_reason) && tr.causation === last.eid &&
      ws?.type === "workspace" && ws.causation_id === last.eid && ws.payload.commit === head && byEid.body?.seq === last.seq,
    JSON.stringify({ last: last && [last.type, last.payload, last.eid], ws: ws && [ws.type, ws.causation_id, ws.payload?.commit], head, causation: tr.causation, byEid: byEid.body }));

  const served = log.filter((e) => e.type === "usage").at(-1)?.payload.served_model ?? null;
  c.expect("model", served === MODEL && tr.model === served, JSON.stringify({ served, trailer: tr.model }));

  const frames = ph.seen.frames.get(t.ulid) ?? new Set();
  const missingFromFrames = log.filter((e) => !frames.has(e.seq)).map((e) => e.seq);
  const runningSeq = log.find((e) => e.type === "status" && e.payload.state === "running")?.seq ?? Infinity;
  const latencies = [];
  for (const e of log) {
    if (e.seq <= runningSeq || (e.actor.kind !== "node" && e.actor.kind !== "agent")) continue;
    const from = Date.parse(e.ts);
    const to = d.appear[e.eid];
    if (to === undefined || windows.some((w) => from <= w.to && to >= w.from)) continue;
    latencies.push(to - from);
  }
  const p = p95(latencies);
  observe(`${c.name}.latency_p95_ms`, p);
  c.expect("streamed", ph.seen.eventsGets === 0 && missingFromFrames.length === 0 && p !== null && p < 1000,
    JSON.stringify({ eventsGets: ph.seen.eventsGets, missingFromFrames, p95: p, n: latencies.length }));

  c.expect("no_horizontal_overflow", t.decisions.every((x) => x.overflow_px <= 0), JSON.stringify(t.decisions.map((x) => x.overflow_px)));
  const perRequest = requests.map((id) => d.approvals.filter((a) => a.id === id).length);
  c.expect("one_card_per_request", requests.length > 0 && perRequest.every((n) => n === 1) && d.approvals.length === requests.length && requests.every((id) => approvals.some((a) => a.payload.request_id === id)),
    JSON.stringify({ requests, perRequest }));

  checkLogEqualsRender(c, log, d);
  checkWire(c, t, log);
  finalChecks.push({ c, ph, t, apiRows: rowsOf(log) });
  observe(`${c.name}.events`, log.length);
  observe(`${c.name}.first_event_to_done_ms`, Date.parse(last.ts) - Date.parse(log[0].ts));
  return log;
}

function checkLogEqualsRender(c, log, d) {
  const apiRows = rowsOf(log);
  const dense = log.every((e, i) => e.seq === i + 1);
  const unique = new Set(log.map((e) => e.eid)).size === log.length;
  const tools = distinct(log, ["tool_call", "tool_result"], "tool_call_id");
  const requests = distinct(log, ["approval_request"], "request_id");
  c.expect("log_equals_render",
    same(d.raw, apiRows) && dense && unique && same(sorted(d.tools), sorted(tools)) && same(sorted(d.approvals.map((a) => a.id)), sorted(requests)),
    JSON.stringify({ dense, unique, rows: `${d.raw.length}/${apiRows.length}`, tools: `${d.tools.length}/${tools.length}`, approvals: `${d.approvals.length}/${requests.length}`, firstDiff: apiRows.findIndex((r, i) => !same(r, d.raw[i])) }));
}

/** Every session/update in the node's wire log became exactly one logged event; chunks add up. */
function checkWire(c, t, log) {
  const byEid = new Map(log.map((e) => [e.eid, e]));
  const wire = node.wire(t.ulid);
  const updates = wire.filter((w) => w.method === "session/update");
  const kinds = {};
  for (const w of updates) kinds[w.update.update?.sessionUpdate ?? w.update.sessionUpdate ?? "?"] = (kinds[w.update.update?.sessionUpdate ?? w.update.sessionUpdate ?? "?"] ?? 0) + 1;
  observe(`${c.name}.wire_updates_by_kind`, kinds);
  const orphan = updates.filter((w) => typeof w.eid !== "string" || !byEid.has(w.eid));
  const chunks = log.filter((e) => e.type === "message_chunk");
  const chunkLines = (eid) => updates.filter((w) => w.eid === eid);
  const meta = (w) => (w.update.update ?? w.update)._meta ?? null;
  const badChunks = chunks.filter((e) => {
    const lines = chunkLines(e.eid);
    return e.payload.parts !== lines.length || !same(e.payload.meta, lines.map(meta));
  });
  const partSum = chunks.reduce((n, e) => n + e.payload.parts, 0);
  const chunkUpdates = updates.filter((w) => /^agent_(message|thought)_chunk$/.test((w.update.update ?? w.update).sessionUpdate)).length;
  c.expect("wire_equals_log", updates.length > 0 && orphan.length === 0 && badChunks.length === 0 && partSum === chunkUpdates,
    JSON.stringify({ updates: updates.length, orphan: orphan.length, badChunks: badChunks.map((e) => e.seq), partSum, chunkUpdates }));
}

/** The phone at the end of each scenario, kept on every run, pass or fail. */
async function screen(name, page = device.page) {
  mkdirSync(join(RUN, "screens"), { recursive: true });
  await page.screenshot({ path: join(RUN, "screens", `${name}.png`) }).catch(() => {});
  writeFileSync(join(RUN, "screens", `${name}.html`), await page.content().catch(() => ""));
}

/** A screenshot and the layout facts behind it, saved in the run dir when a scenario crashes. */
async function evidence(tag, page = device.page) {
  try {
    await page.screenshot({ path: join(RUN, `${tag}.png`) });
    const facts = await page.evaluate(() => {
      const btn = document.querySelector("[data-testid=approval-tray] [data-testid=approval-option]");
      const r = btn?.getBoundingClientRect();
      const hit = r && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return {
        url: location.pathname,
        scroll: [document.documentElement.scrollWidth, document.documentElement.clientWidth, window.scrollY],
        visual: [visualViewport.width, visualViewport.height, visualViewport.scale, visualViewport.offsetTop],
        inner: [innerWidth, innerHeight],
        button: r && [r.x, r.y, r.width, r.height],
        hit: hit && `${hit.tagName}.${hit.className}`,
      };
    });
    observe(`${tag}.layout`, facts);
  } catch (e) {
    observe(`${tag}.layout`, `unavailable: ${e.message}`);
  }
}

/** Runs `fn` with a fresh session per try, retrying only Inconclusive. */
async function scenario(name, fn) {
  let verdict = "INCONCLUSIVE";
  let reason = "";
  let tries = 0;
  while (tries < TRIES) {
    tries++;
    const c = new Checks(name);
    console.log(`== scenario ${name}, try ${tries}`);
    try {
      await fn(c);
      verdict = c.failures.length ? "FAIL" : "PASS";
      reason = c.failures.join("; ");
      await screen(name);
    } catch (e) {
      if (e instanceof Inconclusive) {
        observe(`${name}.inconclusive`, e.message);
        reason = e.message;
        continue;
      }
      verdict = "FAIL";
      reason = `crashed: ${String(e.message ?? e).split("\n")[0]}`;
      await evidence(`${name}-try${tries}`);
      observe(`${name}.crash`, String(e.stack ?? e).split("\n").slice(0, 4).join(" | "));
    }
    break;
  }
  observe(`tries.${name}`, tries);
  console.log(`SCENARIO ${name} ${verdict}${reason ? ` ${reason}` : ""}`);
  return { name, verdict, reason };
}

const sessions = [];
let device;
let me;
let scenarioA = null;

async function runA(c) {
  const t = await turn(device, "allow");
  sessions.push(t);
  if (!t.decisions.length) throw new Inconclusive(`no approval_request before the turn ended (${t.terminal})`);
  if (t.terminal === "done" && !helloPresent(t.ulid)) throw new Inconclusive("the model ended the turn without writing hello.txt after an allow");
  if (!c.expect("terminal", t.terminal === "done", t.terminal)) return;
  await checkCompleted(c, device, t, me);
  scenarioA = t;
}

async function runA2(c, browser) {
  if (!scenarioA) throw new Inconclusive("scenario a has no completed session");
  const minted = await device.page.evaluate(async () => {
    const r = await fetch("/api/pair/codes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "device" }) });
    return { status: r.status, body: await r.json() };
  });
  c.expect("mint_device_code", minted.status === 200, JSON.stringify(minted));
  const ph = await phone(browser, cp.lanUrl);
  try {
    await pair(ph, minted.body.code);
    const devCookie = (await ph.context.cookies()).find((k) => k.name === "alethio_device");
    c.expect("cookie_not_secure", devCookie && devCookie.secure === false && devCookie.httpOnly && devCookie.sameSite === "Strict", JSON.stringify(devCookie));
    const me2 = await ph.page.evaluate(async () => (await fetch("/api/me")).json());
    c.expect("me", typeof me2.device === "string" && me2.device !== me.device, JSON.stringify(me2));
    await ph.page.goto(`/s/${scenarioA.ulid}`);
    await ph.page.locator("[data-testid=session][data-conn=live]").waitFor({ timeout: 15_000 });
    const log = await logOf(ph, scenarioA.ulid);
    await ph.page.locator(`[data-testid=raw-event][data-seq="${log.length}"]`).waitFor({ state: "attached", timeout: 15_000 });
    const d = await dom(ph.page);
    c.expect("stream_connected", (ph.seen.frames.get(scenarioA.ulid)?.size ?? 0) === log.length, `${ph.seen.frames.get(scenarioA.ulid)?.size} of ${log.length}`);
    checkLogEqualsRender(c, log, d);
    const foreign = await api(ph, "/api/pair/codes", { method: "POST", headers: { "content-type": "application/json", origin: "http://evil.example" }, body: JSON.stringify({ kind: "device" }) });
    c.expect("foreign_origin_403", foreign.status === 403, String(foreign.status));
    observe("a2.origin", cp.lanUrl);
  } finally {
    await ph.context.close();
  }
}

async function runR(c) {
  const t = await turn(device, "reject");
  sessions.push(t);
  if (!t.decisions.length) throw new Inconclusive(`no approval_request before the turn ended (${t.terminal})`);
  c.expect("terminal", TERMINAL.has(t.terminal), t.terminal);
  const log = await logOf(device, t.ulid);
  c.expect("rejected", log.filter((e) => e.type === "approval").every((e) => /reject/.test(e.payload.option_id) || e.payload.option_id === "reject"), JSON.stringify(log.filter((e) => e.type === "approval").map((e) => e.payload.option_id)));
  c.expect("hello_absent", !helloPresent(t.ulid));
  const commits = log.filter((e) => e.type === "workspace").map((e) => e.payload.commit);
  const containing = commits.filter((sha) => git(worktree(t.ulid), "ls-tree", "-r", "--name-only", sha).split("\n").includes("hello.txt"));
  c.expect("no_checkpoint_with_hello", containing.length === 0, containing.join(","));
  checkLogEqualsRender(c, log, await dom(device.page));
  finalChecks.push({ c, ph: device, t, apiRows: rowsOf(log) });
}

async function runS(c) {
  const t = await turn(device, "stop");
  sessions.push(t);
  if (!t.decisions.length) throw new Inconclusive(`no approval_request before the turn ended (${t.terminal})`);
  const log = await logOf(device, t.ulid);
  const cancelAt = log.findIndex((e) => e.type === "cancel_request");
  const cancel = log[cancelAt];
  const end = log.findIndex((e, i) => i > cancelAt && e.type === "status" && e.payload.state === "cancelled");
  c.expect("cancel_request", cancel?.actor.kind === "user" && cancel.actor.device === me.device, JSON.stringify(cancel?.actor));
  c.expect("status_cancelled", cancelAt >= 0 && end > cancelAt && log[end].payload.stop_reason === "cancelled" && t.terminal === "cancelled", JSON.stringify(log.filter((e) => e.type === "status").map((e) => e.payload)));
  const view = log.reduce(reduceSession, emptyView(t.session));
  const closed = Object.values(view.approvals);
  await device.page.locator("[data-testid=approval-card]").first().waitFor({ state: "attached" });
  const cards = (await dom(device.page)).approvals;
  c.expect("approval_closed", closed.length > 0 && closed.every((a) => a.closed === "session_ended" && a.decision === null) && cards.length === closed.length && cards.every((a) => /Closed/.test(a.text)),
    JSON.stringify({ view: closed.map((a) => [a.closed, a.decision]), cards }));
  c.expect("hello_absent", !helloPresent(t.ulid));
  let alive = [];
  for (let i = 0; i < 50; i++) {
    alive = t.pgids.flatMap(groupMembers);
    if (!alive.length) break;
    await sleep(100);
  }
  c.expect("adapter_group_gone", t.pgids.length > 0 && alive.length === 0, JSON.stringify({ pgids: t.pgids, alive }));
  finalChecks.push({ c, ph: device, t, apiRows: rowsOf(log) });
}

async function runB(c) {
  const windows = [];
  const restarts = [];
  const bounce = async (t) => {
    const reconnectsBefore = (await dom(device.page)).reconnects;
    await cp.kill9();
    const from = cp.killedAt;
    await sleep(3000);
    await cp.start();
    const restartAt = cp.startedAt;
    await device.page.waitForFunction((n) => {
      const s = document.querySelector("[data-testid=session]");
      return s && s.dataset.conn === "live" && Number(s.dataset.reconnects) > n;
    }, reconnectsBefore, { timeout: 30_000 });
    const pwaLive = Date.now();
    let welcome;
    for (let i = 0; i < 150 && !(welcome = node.welcomes(restartAt)[0]); i++) await sleep(100);
    windows.push({ from, to: Math.max(pwaLive, welcome?.at ?? pwaLive) });
    restarts.push({ downtime_ms: restartAt - from, pwa_reconnect_ms: pwaLive - restartAt, node_reconnect_ms: welcome ? welcome.at - restartAt : null });
    t.bounces = (t.bounces ?? 0) + 1;
  };
  const t = await turn(device, "allow", {
    async onTick(t) {
      if (!t.bounces && (await device.page.locator("[data-testid=raw-event][data-type=message_chunk]").count())) await bounce(t);
    },
    async beforeDecide(t) {
      if (!t.bounces) await bounce(t);
      if (t.bounces === 1) await bounce(t);
    },
  });
  sessions.push(t);
  if (!t.decisions.length) throw new Inconclusive(`no approval_request before the turn ended (${t.terminal})`);
  if (t.terminal === "done" && !helloPresent(t.ulid)) throw new Inconclusive("the model ended the turn without writing hello.txt after an allow");
  observe("scenario_b.downtime_ms", restarts.map((r) => r.downtime_ms));
  observe("scenario_b.node_reconnect_ms", restarts.map((r) => r.node_reconnect_ms));
  observe("scenario_b.pwa_reconnect_ms", restarts.map((r) => r.pwa_reconnect_ms));
  if (!c.expect("terminal", t.terminal === "done", t.terminal)) return;
  const log = await checkCompleted(c, device, t, me, windows);
  const outbox = sqlite(node.db(), "SELECT eid, created_at FROM outbox WHERE session = ? ORDER BY node_seq", [t.session]);
  const counts = new Map();
  for (const e of log) counts.set(e.eid, (counts.get(e.eid) ?? 0) + 1);
  const lost = outbox.filter((r) => counts.get(r.eid) !== 1).map((r) => r.eid);
  c.expect("no_loss", outbox.length > 0 && lost.length === 0, JSON.stringify({ outbox: outbox.length, lost }));
  const nodeSeqs = log.filter((e) => e.node_seq !== null).map((e) => e.node_seq);
  c.expect("no_duplicate", counts.size === log.length && nodeSeqs.every((s, i) => s === i + 1), JSON.stringify({ unique: counts.size, events: log.length, nodeSeqs: nodeSeqs.length }));
  const d = await dom(device.page);
  c.expect("reconnected", restarts.length === 2 && restarts.every((r) => r.node_reconnect_ms !== null) && d.reconnectingSeen > 0, JSON.stringify({ restarts, reconnectingSeen: d.reconnectingSeen }));
  const buffered = outbox.filter((r) => windows.some((w) => Date.parse(r.created_at) >= w.from && Date.parse(r.created_at) <= w.to)).length;
  observe("scenario_b.events_buffered_while_down", buffered);
}

/** The third leg of "log equals render": the SessionDO files after a clean stop, then the API after a restart. */
async function checkStorage(browser) {
  const results = [];
  await browser.close();
  await node.stop();
  const clean = await cp.stopClean();
  observe("clean_workerd_stop", clean);
  results.push(clean);
  for (const f of finalChecks) {
    const rows = sqlite(sessionDbFile(dirs.cp, f.t.session), "SELECT seq, eid, type FROM events ORDER BY seq").map((r) => [r.seq, r.eid, r.type]);
    const ok = same(rows, f.apiRows);
    observe(`${f.c.name}.sqlite_equals_log`, ok ? `ok (${rows.length} rows)` : `FAIL ${rows.length} rows vs ${f.apiRows.length}`);
    results.push(ok);
  }
  await cp.start();
  const cookieHeader = finalChecks[0]?.ph.cookieHeader;
  for (const f of finalChecks) {
    const r = await fetch(`${cp.url}/api/sessions/${f.t.ulid}/events?after=0&limit=1000`, { headers: { cookie: cookieHeader } });
    const ok = r.status === 200 && same(rowsOf((await r.json()).events), f.apiRows);
    observe(`${f.c.name}.log_after_restart`, ok ? "ok" : `FAIL ${r.status}`);
    results.push(ok);
  }
  process.kill(cp.pid, "SIGTERM");
  await Promise.race([cp.exited, sleep(5000)]);
  return results.every(Boolean);
}

const SCENARIOS = { a: runA, a2: runA2, r: runR, s: runS, b: runB };
const only = opt.only ? opt.only.split(",") : Object.keys(SCENARIOS);
const results = [];
let browser;
let storageOk = false;
try {
  await cp.start();
  observe("pairing_code", cp.deviceCode ? "printed" : "missing");
  execFileSync(opt["node-bin"], ["secrets", "set", "provider/deepseek", "--stdin", "--data", dirs.node], { input: process.env.DEEPSEEK_API_KEY || "proxy-injected", env: { PATH: process.env.PATH } });
  node.start();
  for (let i = 0; i < 100 && !node.welcomes().length; i++) await sleep(100);
  observe("node_welcomed", node.welcomes().length > 0);
  // A phone on the LAN has no HTTP proxy. With the container's https_proxy, Chromium sends ws://
  // upgrades to the LAN address through the proxy, which answers 502.
  browser = await chromium.launch({ env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k))) });
  device = await phone(browser, cp.url);
  await pair(device, cp.deviceCode);
  device.cookieHeader = await cookie(device.context);
  me = await device.page.evaluate(async () => (await fetch("/api/me")).json());
  for (const name of only) results.push(await scenario(name, (c) => SCENARIOS[name](c, browser)));
  observe("page_errors", device.seen.errors);
  observe("screens", `${existsSync(join(RUN, "screens")) ? readdirSync(join(RUN, "screens")).filter((f) => f.endsWith(".png")).length : 0} PNGs in ${join(RUN, "screens")}`);
  storageOk = await checkStorage(browser);
} catch (e) {
  results.push({ name: "setup", verdict: "FAIL", reason: String(e.stack ?? e) });
} finally {
  await browser?.close().catch(() => {});
  await node.stop().catch(() => {});
  try {
    process.kill(cp.pid, "SIGKILL");
  } catch {}
}

const tokens = sessions.map((t) => {
  try {
    const db = sessionDbFile(dirs.cp, t.session);
    return JSON.parse(sqlite(db, "SELECT payload FROM events WHERE type = 'usage' ORDER BY seq DESC LIMIT 1")[0]?.payload ?? "{}").used ?? 0;
  } catch {
    return 0;
  }
});
observe("tokens_used", tokens.reduce((a, b) => a + b, 0));
observe("sessions", sessions.length);

const failed = results.filter((r) => r.verdict === "FAIL");
const inconclusive = results.filter((r) => r.verdict === "INCONCLUSIVE");
if (failed.length || !storageOk) {
  console.log(`VERDICT: FAIL ${[...failed.map((r) => `${r.name}: ${r.reason}`), storageOk ? "" : "storage check failed"].filter(Boolean).join(" | ").slice(0, 2000)}`);
  process.exit(1);
}
if (inconclusive.length) {
  console.log(`VERDICT: INCONCLUSIVE ${inconclusive.map((r) => `${r.name}: ${r.reason}`).join(" | ")}`);
  process.exit(2);
}
console.log(`VERDICT: PASS scenarios ${results.map((r) => r.name).join(",")} on ${RUN}`);
