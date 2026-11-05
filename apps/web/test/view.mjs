// The PWA check on a phone-sized Chromium against a real control plane on workerd.
//
//   node apps/web/test/view.mjs [--screens] [--session]     (no flag runs both)
//
// --screens  U12: pairing, the session list and the New task sheet; tokens, fonts, overflow,
//            no third-party requests, no service worker, and a double tap that starts one session.
// --session  U13: the session view driven by a scripted node with two approval requests, a
//            workerd kill while the second waits, and an event type this reader does not know.
// Prints OBSERVE lines, then RESULT PASS or RESULT FAIL; exits non-zero unless PASS.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { ulid } from "ulid";
import { FakeNode } from "../../control-plane/dev/fake-node.ts";
import { stack } from "./stack.mjs";

const PORT = 8794;
const { values: flags } = parseArgs({ options: { screens: { type: "boolean" }, session: { type: "boolean" } } });
const runAll = !flags.screens && !flags.session;
const root = join(import.meta.dirname, "..", ".e2e");
const shots = join(root, "screens");

const failures = [];
const observe = (k, v) => console.log(`OBSERVE ${k}: ${v}`);
function expect(name, ok, detail = "") {
  if (!ok) failures.push(`${name}${detail ? ` (${detail})` : ""}`);
}

async function phone(browser, s) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, baseURL: s.url });
  const page = await context.newPage();
  const seen = { thirdParty: [], eventsGets: 0, sessionPosts: 0, sockets: [] };
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.origin !== s.url && u.protocol !== "data:") seen.thirdParty.push(r.url());
    if (/\/api\/sessions\/[^/]+\/events/.test(u.pathname)) seen.eventsGets++;
    if (r.method() === "POST" && u.pathname === "/api/sessions") seen.sessionPosts++;
  });
  page.on("websocket", (ws) => seen.sockets.push(ws.url()));
  page.on("pageerror", (e) => failures.push(`page error: ${e.message}`));
  return { context, page, seen };
}

async function overflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

async function pair(page, code) {
  await page.goto("/");
  await page.getByTestId("pair-code").fill(code);
  await page.getByTestId("pair-submit").click();
  await page.getByTestId("new-task").waitFor();
}

async function nodeOnline(s) {
  const { node, token } = await s.claimNode();
  const fake = await FakeNode.connect(s.url, token, node);
  await fake.hello("laptop");
  await fake.ping();
  return { node, token, fake };
}

async function cookieHeader(context) {
  return (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
}

async function screens(browser) {
  const dir = join(root, `view-screens-${Date.now()}`);
  const s = await stack(dir, PORT);
  try {
    const { fake } = await nodeOnline(s);
    const { context, page, seen } = await phone(browser, s);
    const overflows = {};
    const shot = async (name) => {
      overflows[name] = await overflow(page);
      await page.screenshot({ path: join(shots, `${name}.png`) });
    };

    await page.goto("/");
    await page.getByTestId("pair-code").waitFor();
    await shot("01-pair");
    await page.getByTestId("pair-code").fill("1234512345");
    await page.getByTestId("pair-submit").click();
    await page.getByTestId("pair-error").waitFor();
    await shot("02-pair-error");
    await page.getByTestId("pair-code").fill(s.codes.device);
    await page.getByTestId("pair-submit").click();
    await page.getByTestId("empty-sessions").waitFor();
    await shot("03-sessions-empty");

    await page.getByTestId("new-task").click();
    await page.getByTestId("prompt").fill("create hello.txt containing hi");
    await page.locator("[data-testid=chip-node] .dot.on").waitFor();
    await shot("04-new-task");
    await page.evaluate(() => {
      const form = document.querySelector("[data-testid=new-task-sheet]");
      form.requestSubmit();
      form.requestSubmit();
    });
    await page.waitForURL(/\/s\/[0-9A-Z]{26}$/);
    await page.goto("/");
    await page.getByTestId("session-row").first().waitFor();
    await shot("05-sessions-row");

    const r = await fetch(`${s.url}/api/sessions`, { headers: { cookie: await cookieHeader(context) } });
    const sessions = await r.json();
    const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await page.evaluate(() => document.fonts.ready);
    const fonts = await page.evaluate(() => [...new Set([...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/"/g, "")))]);
    const workers = await page.evaluate(async () => (await navigator.serviceWorker?.getRegistrations())?.length ?? 0);
    const manifest = await (await fetch(`${s.url}/manifest.webmanifest`)).json();
    const worst = Math.max(...Object.values(overflows));

    observe("body_bg", bodyBg);
    observe("fonts_loaded", ["Instrument Sans", "IBM Plex Mono"].filter((f) => fonts.includes(f)).join(", "));
    observe("horizontal_overflow", worst > 0 ? `${worst}px on ${Object.keys(overflows).filter((k) => overflows[k] > 0).join(", ")}` : "none");
    observe("third_party_requests", seen.thirdParty.length);
    observe("service_workers", workers);
    observe("manifest", `${manifest.name} display=${manifest.display} start_url=${manifest.start_url}`);
    observe("double_tap", `${seen.sessionPosts} posts, ${sessions.length} session`);
    observe("screens", `${Object.keys(overflows).length} PNGs in ${shots}`);

    expect("body_bg", bodyBg === "rgb(9, 16, 16)", bodyBg);
    expect("fonts_loaded", fonts.includes("Instrument Sans") && fonts.includes("IBM Plex Mono"), fonts.join(","));
    expect("horizontal_overflow", worst <= 0, JSON.stringify(overflows));
    expect("third_party_requests", seen.thirdParty.length === 0, seen.thirdParty.join(" "));
    expect("service_workers", workers === 0);
    expect("double_tap", seen.sessionPosts === 2 && sessions.length === 1, `${seen.sessionPosts} posts, ${sessions.length} sessions`);
    fake.close();
    await context.close();
  } finally {
    await s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A scripted node: its own eids and node_seq, so they continue across a reconnect. */
function nodeScript(node, session) {
  let seq = 0;
  const actorAgent = { kind: "agent", harness: "claude-code" };
  const actorNode = { kind: "node", node };
  return (type, payload, o = {}) => ({
    v: 1,
    eid: o.eid ?? `${node}/ev_${ulid()}`,
    ts: new Date().toISOString(),
    actor: o.actor === "node" || type === "status" || type === "workspace" ? actorNode : actorAgent,
    causation_id: o.causation_id ?? null,
    node_seq: ++seq,
    type,
    payload,
  });
}

const OPTIONS = [
  { option_id: "allow_always", kind: "allow_always", name: "Yes, allow all edits during this session" },
  { option_id: "allow", kind: "allow_once", name: "Yes" },
  { option_id: "reject", kind: "reject_once", name: "No" },
];

async function session(browser) {
  const dir = join(root, `view-session-${Date.now()}`);
  const s = await stack(dir, PORT);
  try {
    const link = await nodeOnline(s);
    let fake = link.fake;
    const { context, page, seen } = await phone(browser, s);
    await page.addInitScript(() => {
      window.__reconnectingSeen = 0;
      new MutationObserver(() => {
        if (document.querySelector("[data-testid=reconnecting]")) window.__reconnectingSeen++;
      }).observe(document, { subtree: true, childList: true });
    });
    await pair(page, s.codes.device);
    await page.getByTestId("new-task").click();
    await page.getByTestId("prompt").fill("create hello.txt containing hi");
    await page.locator("[data-testid=start]:not([disabled])").click();
    await page.getByTestId("session").waitFor();

    const job = await fake.job(undefined, 10_000);
    fake.ack(job);
    const sid = job.session;
    const ulidOfSession = sid.slice("session:".length);
    const ev = nodeScript(link.node, sid);
    const send = async (e) => {
      const r = await fake.batch(sid, [e]);
      if (r.t !== "ack") throw new Error(`node batch rejected: ${JSON.stringify(r)}`);
    };
    const decision = async (requestId) => {
      for (;;) {
        const j = await fake.job(sid, 20_000);
        fake.ack(j);
        if (j.body.kind === "approval_decision" && j.body.decision.request_id === requestId) return j;
      }
    };
    const allow = (requestId) => page.locator(`[data-testid=approval-card][data-request-id="${requestId}"] [data-option-kind=allow_once]`).click();
    const req1 = `apr_${ulid()}`;
    const req2 = `apr_${ulid()}`;
    const doneEid = `${link.node}/ev_${ulid()}`;

    await send(ev("status", { state: "starting" }));
    await send(ev("status", { state: "running" }));
    await send(ev("message_chunk", { channel: "thought", text: "The user wants a file.", parts: 2, meta: [null, null] }));
    await send(ev("message_chunk", { channel: "answer", text: "I'll create hello.txt.", parts: 1, meta: [null] }));
    await send(ev("tool_call", { tool_call_id: "toolu_1", op: "create", title: "Write hello.txt", kind: "edit", status: "pending", raw_input: { file_path: "/home/user/coding-agent-project/.e2e/run-20261105-092425/work/worktrees/01M6NGC6B7WJM2YG4BZEDYBE6S/hello.txt", content: "hi\n" }, raw: {} }));
    await send(ev("approval_request", { request_id: req1, tool_call_id: "toolu_1", options: OPTIONS, raw: {} }));
    await page.locator(`[data-testid=approval-card][data-request-id="${req1}"]`).waitFor();
    await page.screenshot({ path: join(shots, "06-session-approval.png") });
    const approvalOverflow = await overflow(page);
    observe("approval_overflow", approvalOverflow > 0 ? `${approvalOverflow}px` : "none");
    expect("approval_overflow", approvalOverflow <= 0, `${approvalOverflow}px`);
    await allow(req1);
    await decision(req1);
    await send(ev("tool_result", { tool_call_id: "toolu_1", op: "patch", status: "completed", raw: {} }));
    await send(ev("tool_call", { tool_call_id: "toolu_2", op: "create", title: "Run git status", kind: "execute", status: "pending", raw_input: { command: "git status --short" }, raw: {} }));
    await send(ev("approval_request", { request_id: req2, tool_call_id: "toolu_2", options: OPTIONS, raw: {} }));
    await page.locator(`[data-testid=approval-card][data-request-id="${req2}"] [data-option-kind=allow_once]`).waitFor();

    await s.kill("SIGKILL");
    const injected = s.writeSessionDO(`SELECT 1 FROM events WHERE eid = 'cp/${ulidOfSession}/prompt'`, [
      `INSERT INTO events SELECT max(seq) + 1, 'cp/${ulidOfSession}/future/1', 1, '${new Date().toISOString()}', 16, '{"kind":"control_plane"}', 'cp', 'spawn', '{"child":"session:01JC0000000000000000000009"}', 'test', NULL, NULL FROM events`,
      `UPDATE meta SET value = json_set(value, '$.last_seq', (SELECT max(seq) FROM events)) WHERE key = 'view'`,
    ]);
    await page.locator("[data-testid=session][data-conn=reconnecting]").waitFor();
    await new Promise((r) => setTimeout(r, 1000));
    await s.start();
    fake.close();
    fake = await FakeNode.connect(s.url, link.token, link.node);
    await fake.hello("laptop");
    await page.locator("[data-testid=session][data-conn=live]").waitFor({ timeout: 15_000 });
    await page.locator('[data-testid=raw-event][data-type="spawn"]').waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
    await allow(req2);
    const d2 = await decision(req2);
    const decisionOverNewSocket = fake !== link.fake && fake.frames.some((f) => f === d2);
    await send(ev("tool_result", { tool_call_id: "toolu_2", op: "patch", status: "completed", raw: {} }));
    await send(ev("message_chunk", { channel: "answer", text: "Created hello.txt with the text hi.", parts: 1, meta: [null] }));
    await send(ev("usage", { used: 18234, size: 128000, served_model: "deepseek-flash", harness_cost: null, raw: {} }));
    await send(
      ev(
        "workspace",
        {
          op: "checkpoint",
          node: link.node,
          repo: { provider: "node_local", node: link.node, name: "scratch" },
          branch: `alethio/${ulidOfSession}`,
          commit: "3f1c2a9d0b7e4c6a8f5d2e1b0c9a8f7e6d5c4b3a",
          parent: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
          files_changed: 1,
          agent_commits: 0,
          trailers: { agent_session: sid, causation_id: doneEid, harness: "claude-code", model: "deepseek-flash" },
        },
        { causation_id: doneEid },
      ),
    );
    await send(ev("status", { state: "done", stop_reason: "end_turn" }, { eid: doneEid }));
    await page.locator("[data-testid=session-head] [data-testid=state-pill][data-state=done]").waitFor();
    await page.getByTestId("raw-toggle").click();
    await page.screenshot({ path: join(shots, "07-session-done.png"), fullPage: true });

    const log = (await (await fetch(`${s.url}/api/sessions/${ulidOfSession}/events?after=0`, { headers: { cookie: await cookieHeader(context) } })).json()).events;
    const dom = await page.evaluate(() => ({
      raw: [...document.querySelectorAll("[data-testid=raw-event]")].map((r) => [Number(r.dataset.seq), r.dataset.eid, r.dataset.type, r.dataset.unknown === "true"]),
      tools: [...document.querySelectorAll("[data-testid=tool-card]")].map((c) => c.dataset.toolCallId),
      approvals: [...document.querySelectorAll("[data-testid=approval-card]")].map((c) => c.dataset.requestId),
      reconnects: Number(document.querySelector("[data-testid=session]").dataset.reconnects),
      reconnectingSeen: window.__reconnectingSeen,
    }));
    const logRows = log.map((e) => [e.seq, e.eid, e.type]);
    const domRows = dom.raw.map(([seq, eid, type]) => [seq, eid, type]);
    const logTools = [...new Set(log.filter((e) => e.type === "tool_call" || e.type === "tool_result").map((e) => e.payload.tool_call_id))];
    const logRequests = [...new Set(log.filter((e) => e.type === "approval_request").map((e) => e.payload.request_id))];
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const sorted = (a) => [...a].sort();
    const perRequest = logRequests.map((id) => dom.approvals.filter((x) => x === id).length);
    const renderedEqualsLog = same(domRows, logRows) && same(sorted(dom.tools), sorted(logTools)) && same(sorted(dom.approvals), sorted(logRequests));
    const unknownRow = dom.raw.find(([, , type]) => type === "spawn");

    observe("session_events", log.length);
    observe("approval_cards", perRequest.every((n) => n === 1) && dom.approvals.length === logRequests.length ? "one per request_id" : `per request ${perRequest.join(",")}, total ${dom.approvals.length}`);
    observe("rendered_equals_log", `${renderedEqualsLog} (raw rows ${domRows.length}/${logRows.length}, tool cards ${dom.tools.length}/${logTools.length}, approval cards ${dom.approvals.length}/${logRequests.length})`);
    observe("unknown_event_injected", injected === 1);
    observe("unknown_event_rendered_raw", Boolean(unknownRow?.[3]));
    observe("events_get_requests", seen.eventsGets);
    observe("stream_socket_attempts", seen.sockets.length);
    observe("reconnects", dom.reconnects);
    observe("reconnecting_bar_shown", dom.reconnectingSeen > 0);
    observe("decision_over_new_node_socket", decisionOverNewSocket);

    expect("approval_cards", perRequest.every((n) => n === 1) && dom.approvals.length === logRequests.length && logRequests.length === 2);
    expect("rendered_equals_log", renderedEqualsLog, JSON.stringify({ domRows, logRows }));
    expect("unknown_event_injected", injected === 1);
    expect("unknown_event_rendered_raw", Boolean(unknownRow?.[3]));
    expect("events_get_requests", seen.eventsGets === 0);
    expect("reconnects", dom.reconnects === 1, String(dom.reconnects));
    expect("reconnecting_bar_shown", dom.reconnectingSeen > 0);
    expect("decision_over_new_node_socket", decisionOverNewSocket);
    fake.close();
    await context.close();
  } finally {
    await s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

mkdirSync(shots, { recursive: true });
const browser = await chromium.launch();
try {
  if (runAll || flags.screens) await screens(browser);
  if (runAll || flags.session) await session(browser);
} catch (e) {
  failures.push(`crashed: ${e.stack ?? e}`);
} finally {
  await browser.close();
}
if (failures.length) {
  for (const f of failures) console.log(`FAIL ${f}`);
  console.log("RESULT FAIL");
  process.exit(1);
}
console.log("RESULT PASS");
process.exit(0);
