// The PWA check on a phone-sized Chromium against a real control plane on workerd.
//
//   node apps/web/test/view.mjs [--screens] [--settings] [--session]     (no flag runs all)
//
// --screens   pairing, the session list and the New task sheet with its harness, model and effort
//             pickers; tokens, fonts, overflow, no third-party requests, no service worker, a double
//             tap that starts one session, and one esbuild setup for the Worker bundle.
// --settings  the Harnesses & models view against a node with four harnesses and two gateway models.
// --session   the session view driven by a scripted node with two approval requests, a workerd kill
//             while the second waits, an event type this reader does not know, gateway spend from
//             model_call events, an inline gateway warning, and the stream's close codes.
// --tree         a root on one machine and a child forked onto another: each agent row and the
//                session header name the agent's machine, and the child shows its placement block.
// --machines     the Machines view with one online machine and one offline, their harnesses and
//                workspace providers, and the live agents of a machine.
// --picker       the New task model picker against a node whose plan login takes each state: the
//                gateway and plan groups with the picker note, the one reason an off group gives
//                at both widths, the first-use confirmation, and the start job's source.
// --replication  a second workerd as a replica of the first: the sync replica is marked, a hand-off
//                needs two taps, a login link opens the replica once, which is read-only and cannot
//                be force-promoted while its primary answers.
// --inbox        a signed GitHub webhook replayed into a source opens a work item; Start pre-fills
//                New task with its body.
// --desktop      a view-only window (M5, M5.1 §1.4): a viewer claimed outside the page, as the desktop
//                shell claims it, sees every screen with no action control and "Approve on your
//                phone", harness chips by probe state that a capabilities frame updates,
//                `#pair=<code>` filled in, and `#view=<code>` claims nothing.
// --design       the design follow-ups on those screens: cut text has Show all, native controls take
//                the tokens in both themes, and every sticky or fixed bar, the rail and the text at
//                each end of a phone screen clear the safe area, in portrait and in landscape at a phone
//                width (844) and a desktop-layout width (932), under each Rótulo preset and Classic system.
// --parity       screen parity (M5.1 §1.6): scripts/e2e/parity.mjs walks every screen at 390x844 and
//                1280x820 for a phone, a desktop with and without phone-only approvals, a viewer and
//                a browser with no credential, each claimed outside the page, against seeded data
//                (a conversation waiting on an approval whose agent text is hostile markup, its tree,
//                a peer deployment, a work item) under the CSP the control plane serves.
// Prints OBSERVE lines, then RESULT PASS or RESULT FAIL; exits non-zero unless PASS.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { EVENT_TYPES } from "@alethio/protocol";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { ulid } from "ulid";
import { AGENT_CAPABILITIES, FAKE_CAPABILITIES, FakeNode, loginOffer, withLogins } from "../../control-plane/dev/fake-node.ts";
import { add, CSP_COUNTER, DESKTOP_APP_WHEN, emptyTotal, openModelPicker, playwrightDriver, walk, WIDTHS } from "../../../scripts/e2e/parity.mjs";
import { SCREENS } from "../src/screens.ts";
import { stack } from "./stack.mjs";

const MODES = ["screens", "settings", "session", "tree", "machines", "picker", "replication", "inbox", "desktop", "design", "parity"];
const { values: flags } = parseArgs({ options: Object.fromEntries(MODES.map((m) => [m, { type: "boolean" }])) });
const runAll = MODES.every((m) => !flags[m]);
const repo = join(import.meta.dirname, "../../..");
const root = join(import.meta.dirname, "..", ".e2e");
const shots = join(root, "screens");

const failures = [];
const observe = (k, v) => console.log(`OBSERVE ${k}: ${v}`);
function expect(name, ok, detail = "") {
  if (!ok) failures.push(`${name}${detail ? ` (${detail})` : ""}`);
}

async function phone(browser, s, colorScheme = "dark") {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, baseURL: s.url, colorScheme });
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
  // A conversation (every New task, M5.1 §1.3) needs a node with agents.
  await fake.hello("laptop", { ...FAKE_CAPABILITIES, features: ["agents"] });
  await fake.ping();
  return { node, token, fake };
}

/** Files that set up esbuild for the Worker bundle (they import esbuild and name its entry). */
function workerEsbuildSetups() {
  const walk = (dir) =>
    readdirSync(dir).flatMap((n) => {
      if (["node_modules", "dist", ".e2e", ".probe", ".data"].includes(n)) return [];
      const p = join(dir, n);
      return statSync(p).isDirectory() ? walk(p) : /\.(m?js|ts)$/.test(n) ? [p] : [];
    });
  return ["apps/control-plane", "apps/web", "scripts"]
    .flatMap((d) => walk(join(repo, d)))
    .filter((f) => {
      const text = readFileSync(f, "utf8");
      return /^import [^\n]* from "esbuild";$/m.test(text) && text.includes("src/index.ts");
    })
    .map((f) => relative(repo, f));
}

/** Claims `code` as the desktop shell does, outside any page, and gives `context` the cookie. */
async function claimInto(context, s, code, kind, name) {
  const r = await fetch(`${s.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: s.url }, body: JSON.stringify({ code, kind, name }) });
  if (!r.ok) throw new Error(`${kind} claim: ${r.status} ${await r.text()}`);
  const value = r.headers.getSetCookie().map((c) => c.match(/^alethio_device=([^;]+)/)?.[1]).find(Boolean);
  if (!value) throw new Error(`${kind} claim set no cookie`);
  await context.addCookies([{ name: "alethio_device", value, url: s.url }]);
  return `alethio_device=${value}`;
}

async function cookieHeader(context) {
  return (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
}

async function screens(browser) {
  const dir = join(root, `view-screens-${Date.now()}`);
  const s = await stack(dir);
  try {
    const { fake } = await nodeOnline(s);
    const { context, page, seen } = await phone(browser, s);
    const overflows = {};
    const shot = async (name) => {
      overflows[name] = await overflow(page);
      await page.screenshot({ path: join(shots, `${name}.png`) });
    };

    // GET /api/me: two lost replies are asked again with no offline screen; a control plane gone for
    // every try shows it, and the screen goes once the control plane answers again, with no tap.
    await page.addInitScript(() => {
      window.__offlineShown = 0;
      new MutationObserver(() => {
        if (document.querySelector("[data-testid=offline]")) window.__offlineShown++;
      }).observe(document, { subtree: true, childList: true });
    });
    // The bundle answered 503 by the edge once: the page reloads and starts.
    let bundleGets = 0;
    await page.route("**/app.js", (r) => (++bundleGets === 1 ? r.fulfill({ status: 503, contentType: "text/html", body: "<html>destination unavailable</html>" }) : r.continue()));
    await page.goto("/");
    const bundleBack = await page.getByTestId("pair-code").waitFor({ timeout: 15_000 }).then(() => true, () => false);
    await page.unroute("**/app.js");
    observe("bundle_reload", `${bundleGets} gets, started ${bundleBack}`);
    expect("bundle_reload", bundleBack && bundleGets === 2, `${bundleGets} gets, started ${bundleBack}`);
    let lost = 2;
    let meGets = 0;
    await page.route("**/api/me", (r) => (meGets++, lost-- > 0 ? r.fulfill({ status: 503, contentType: "text/html", body: "<html>bad gateway</html>" }) : r.continue()));
    await page.goto("/");
    await page.getByTestId("pair-code").waitFor();
    const retried = { me: meGets, offline: await page.evaluate(() => window.__offlineShown) };
    await page.unroute("**/api/me");
    await page.route("**/api/me", (r) => r.abort("connectionrefused"));
    const goneAt = Date.now();
    await page.reload();
    await page.getByTestId("offline").waitFor({ timeout: 15_000 });
    const offlineAfterMs = Date.now() - goneAt;
    await page.unroute("**/api/me");
    const back = await page.getByTestId("pair-code").waitFor({ timeout: 20_000 }).then(() => true, () => false);
    observe("me_retry", `${JSON.stringify(retried)} offline after ${offlineAfterMs} ms, recovered ${back}`);
    expect("me_retry", retried.me === 3 && retried.offline === 0, JSON.stringify(retried));
    expect("me_offline_recovers", offlineAfterMs >= 7000 && back, `offline after ${offlineAfterMs} ms, recovered ${back}`);
    await shot("01-pair");
    await page.getByTestId("pair-code").fill("1234-567890123456");
    await page.getByTestId("pair-submit").click();
    await page.getByTestId("pair-error").waitFor();
    await shot("02-pair-error");
    await page.getByTestId("pair-code").fill(s.codes.device);
    await page.getByTestId("pair-submit").click();
    await page.getByTestId("empty-sessions").waitFor();
    await shot("03-sessions-empty");

    const createBodies = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && new URL(r.url()).pathname === "/api/sessions") createBodies.push(JSON.parse(r.postData() ?? "{}"));
    });
    await page.getByTestId("new-task").click();
    await page.getByTestId("prompt").fill("create hello.txt containing hi");
    await page.getByRole("radiogroup", { name: "Machine", exact: true }).getByRole("radio", { name: "laptop", exact: true }).waitFor();
    const chip = (group, value) => page.locator(`[data-testid=${group}] [data-value="${value}"]`);
    await chip("pick-harness", "claude-code").waitFor();
    await chip("pick-harness", "pi").click({ force: true, timeout: 2000 }).catch(() => {});
    const piDisabled = await chip("pick-harness", "pi").isDisabled();
    const piChecked = await chip("pick-harness", "pi").getAttribute("aria-checked");
    const notPickable = piDisabled && piChecked === "false" && (await chip("pick-harness", "claude-code").getAttribute("aria-checked")) === "true";
    await chip("pick-harness", "codex").click();
    const unavailableModelDisabled = await chip("pick-model", "openrouter/qwen3-coder").isDisabled();
    await chip("pick-model", "deepseek-flash").click();
    await chip("pick-effort", "low").click();
    const dshEfforts = await (async () => {
      await chip("pick-harness", "dsh").click();
      const list = await page.locator("[data-testid=pick-effort] [data-value]").evaluateAll((els) => els.map((e) => e.dataset.value));
      await chip("pick-harness", "codex").click();
      await chip("pick-effort", "low").click();
      return list;
    })();
    const opencodePick = await (async () => {
      await chip("pick-harness", "opencode").click();
      const efforts = await page.locator("[data-testid=pick-effort] [data-value]").evaluateAll((els) => els.map((e) => e.dataset.value));
      const floors = await page.locator("[data-testid=pick-floor] [data-value]").evaluateAll((els) => els.filter((e) => !e.disabled).map((e) => e.dataset.value));
      const models = await page.locator("[data-testid=pick-model] [data-value]").evaluateAll((els) => els.map((e) => e.dataset.value));
      const groups = await page.locator("[data-testid=pick-model]").innerText();
      await chip("pick-harness", "codex").click();
      await chip("pick-effort", "low").click();
      return { efforts: efforts.join(","), floors: floors.join(","), models: models.join(","), plan: /ChatGPT|Claude/.test(groups) };
    })();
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
    const body = createBodies[0] ?? {};
    const setups = workerEsbuildSetups();
    observe("disabled_harness_not_pickable", notPickable);
    observe("unavailable_model_disabled", unavailableModelDisabled);
    observe("effort_choices_dsh", dshEfforts.join(","));
    observe("opencode_pick", JSON.stringify(opencodePick));
    observe("create_body", `harness=${body.harness} model=${body.model} effort=${body.effort} conversation=${body.conversation}`);
    observe("esbuild_imports", `${setups.length} (${setups.join(", ")})`);
    observe("screens", `${Object.keys(overflows).length} PNGs in ${shots}`);
    expect("disabled_harness_not_pickable", notPickable);
    expect("unavailable_model_disabled", unavailableModelDisabled);
    expect("effort_choices_dsh", dshEfforts.join(",") === "default,low,high,max", dshEfforts.join(","));
    expect("opencode_pick", opencodePick.efforts === "default,low,medium,high,max" && opencodePick.floors === "per_tool,escalation,none" && opencodePick.models === "deepseek-flash" && !opencodePick.plan, JSON.stringify(opencodePick));
    expect("create_body", body.harness === "codex" && body.model === "deepseek-flash" && body.effort === "low" && body.conversation === true, JSON.stringify(body));
    expect("create_bodies_agree", createBodies.every((b) => JSON.stringify(b) === JSON.stringify(body)));
    expect("esbuild_imports", setups.length === 1 && setups[0] === "apps/control-plane/build.mjs", setups.join(","));

    expect("body_bg", bodyBg === "rgb(251, 239, 214)", bodyBg);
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

async function settings(browser) {
  const dir = join(root, `view-settings-${Date.now()}`);
  const s = await stack(dir);
  try {
    const { fake } = await nodeOnline(s);
    const { context, page } = await phone(browser, s);
    await pair(page, s.codes.device);
    await page.getByTestId("open-settings").click();
    await page.waitForURL(/\/settings$/);
    await page.locator("[data-testid=harness-row]").nth(4).waitFor();
    const rows = await page.locator("[data-testid=harness-row]").evaluateAll((els) => els.map((e) => `${e.dataset.harness}=${e.dataset.state}`));
    const models = [...new Set(await page.locator(".settings-models .mono").allTextContents())];
    const piDetail = await page.locator("[data-testid=harness-row][data-harness=pi] .detail").textContent();
    const keys = await page.locator(".settings-keys").innerText();
    await page.screenshot({ path: join(shots, "08-settings.png"), fullPage: true });
    const over = await overflow(page);

    observe("harness_rows", rows.join(" "));
    observe("model_rows", models.join(" "));
    observe("settings_overflow", over > 0 ? `${over}px` : "none");
    expect("harness_rows", rows.join(" ") === "claude-code=ready codex=ready dsh=ready opencode=ready pi=not_installed", rows.join(" "));
    expect("model_rows", models.join(" ") === "deepseek-flash openrouter/qwen3-coder", models.join(" "));
    expect("pi_detail", Boolean(piDetail?.includes("not installed")), piDetail ?? "");
    expect("provider_key_availability", keys.includes("deepseek · configured on laptop") && keys.includes("openrouter · not set"), keys);
    expect("settings_overflow", over <= 0, `${over}px`);
    fake.close();
    await context.close();
  } finally {
    await s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** USD to 4 decimals from integer nano-USD with BigInt, independent of the app's formatter. */
function usdOf(nanousd) {
  const t = (BigInt(nanousd) + 50_000n) / 100_000n;
  return `$${t / 10_000n}.${String(t % 10_000n).padStart(4, "0")}`;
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

const modelCalls = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/model-calls.json"), "utf8"));

async function session(browser) {
  const dir = join(root, `view-session-${Date.now()}`);
  const s = await stack(dir);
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

    const nodeWritesModelCall = EVENT_TYPES.includes("model_call");
    if (nodeWritesModelCall) for (const call of modelCalls) await send(ev("model_call", call, { actor: "node" }));
    const sqlText = (v) => `'${JSON.stringify(v).replaceAll("'", "''")}'`;
    const injectedCalls = nodeWritesModelCall
      ? []
      : modelCalls.map(
          (call, i) =>
            `INSERT INTO events SELECT max(seq) + 1, 'cp/${ulidOfSession}/fixture/model_call/${i}', 1, '${new Date().toISOString()}', 16, ${sqlText({ kind: "node", node: link.node })}, 'cp', 'model_call', ${sqlText(call)}, 'test', NULL, NULL FROM events`,
        );
    await send(ev("error", { where: "gateway", message: "gateway_bypass_suspected", raw: null }, { actor: "node" }));
    await page.locator("[data-testid=warning-block][data-where=gateway]").waitFor();

    await s.kill("SIGKILL");
    const injected = s.writeSessionDO(`SELECT 1 FROM events WHERE eid = 'cp/${ulidOfSession}/prompt'`, [
      `INSERT INTO events SELECT max(seq) + 1, 'cp/${ulidOfSession}/future/1', 1, '${new Date().toISOString()}', 16, '{"kind":"control_plane"}', 'cp', 'teleport', '{"child":"session:01JC0000000000000000000009"}', 'test', NULL, NULL FROM events`,
      ...injectedCalls,
      `UPDATE meta SET value = json_set(value, '$.last_seq', (SELECT max(seq) FROM events)) WHERE key = 'view'`,
    ]);
    await page.locator("[data-testid=session][data-conn=reconnecting]").waitFor();
    await new Promise((r) => setTimeout(r, 1000));
    await s.start();
    fake.close();
    fake = await FakeNode.connect(s.url, link.token, link.node);
    await fake.hello("laptop");
    await page.locator("[data-testid=session][data-conn=live]").waitFor({ timeout: 15_000 });
    await page.locator('[data-testid=raw-event][data-type="teleport"]').waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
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
    const unknownRow = dom.raw.find(([, , type]) => type === "teleport");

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

    const spendEl = page.getByTestId("spend");
    const rendered = { nanousd: Number(await spendEl.getAttribute("data-nanousd")), text: (await spendEl.textContent()).trim() };
    const logSum = log.filter((e) => e.type === "model_call").reduce((n, e) => n + (e.payload.cost?.nanousd ?? 0), 0);
    const fixtureSum = modelCalls.reduce((n, c) => n + (c.cost?.nanousd ?? 0), 0);
    const spendOk = rendered.nanousd === logSum && logSum === fixtureSum && rendered.text === `${usdOf(fixtureSum)} gateway`;
    observe("model_call_path", nodeWritesModelCall ? "node" : "injected (the protocol has no model_call until U1, so the node allow-list refuses it)");
    observe("spend_rendered_equals_sum", `${spendOk} (rendered ${rendered.nanousd} "${rendered.text}", log ${logSum}, fixture ${fixtureSum})`);
    observe("warning_inline", await page.locator("[data-testid=warning-block]").evaluateAll((els) => els.map((e) => e.dataset.where).join(",")));
    expect("spend_rendered_equals_sum", spendOk, JSON.stringify({ rendered, logSum, fixtureSum }));

    expect("approval_cards", perRequest.every((n) => n === 1) && dom.approvals.length === logRequests.length && logRequests.length === 2);
    expect("rendered_equals_log", renderedEqualsLog, JSON.stringify({ domRows, logRows }));
    expect("unknown_event_injected", injected === 1);
    expect("unknown_event_rendered_raw", Boolean(unknownRow?.[3]));
    expect("events_get_requests", seen.eventsGets === 0);
    expect("reconnects", dom.reconnects === 1, String(dom.reconnects));
    expect("reconnecting_bar_shown", dom.reconnectingSeen > 0);
    expect("decision_over_new_node_socket", decisionOverNewSocket);

    const unknownSockets = seen.sockets.length;
    await page.goto(`/s/${ulid()}`);
    await page.locator("[data-testid=stream-ended][data-reason=not_found]").waitFor();
    await new Promise((r) => setTimeout(r, 1500));
    const notFoundAttempts = seen.sockets.length - unknownSockets;
    await page.screenshot({ path: join(shots, "09-session-not-found.png") });
    observe("stream_unknown_session", `ended not_found after ${notFoundAttempts} attempt${notFoundAttempts === 1 ? "" : "s"}`);
    expect("stream_unknown_session", notFoundAttempts === 1, String(notFoundAttempts));

    await page.goto(`/s/${ulidOfSession}`);
    await page.locator("[data-testid=session][data-conn=live]").waitFor();
    await context.clearCookies();
    await s.kill("SIGKILL");
    await s.start();
    const toPairing = await page.getByTestId("pair").waitFor({ timeout: 15_000 }).then(() => true, () => false);
    observe("stream_unauthorized", toPairing ? "routed to pairing" : "stayed");
    expect("stream_unauthorized", toPairing);
    fake.close();
    await context.close();
  } finally {
    await s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- M4 (docs/M4-PLAN.md §4) ----------

const SEAL = "view-seal-key-0123456789abcdef0123";
const REPL = "view-repl-secret-0123456789abcdef";
const REMOTE = { provider: "remote", repo: "app", base: "refs/heads/main" };
const WORKSPACES = [
  { provider: "git-worktree", ready: true, detail: null },
  { provider: "repo", ready: true, detail: null },
  { provider: "container", ready: false, detail: "no image node:22.23.3-bookworm" },
];
const deploymentEnv = (cp, index) => ({ ALETHIO_CP_ID: cp, ALETHIO_CP_INDEX: String(index), ALETHIO_SEAL_KEY: SEAL, ALETHIO_REPL_SECRET: REPL, ALETHIO_REPL_TICK_MS: "200" });

async function http(s, cookie, path, body, method = body === undefined ? "GET" : "POST") {
  const r = await fetch(`${s.url}${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json", origin: s.url }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: text };
  }
}

/** A second node: a code minted by the paired device, claimed, and linked with `caps`. */
async function secondNode(s, cookie, name, caps) {
  const code = (await http(s, cookie, "/api/pair/codes", { kind: "node" })).body.code;
  const r = await fetch(`${s.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, kind: "node", name }) });
  const { node, token } = await r.json();
  const fake = await FakeNode.connect(s.url, token, node);
  await fake.hello(name, caps);
  return { node, token, fake };
}

const agentCaps = (harnesses) => ({ ...AGENT_CAPABILITIES, harnesses: AGENT_CAPABILITIES.harnesses.filter((h) => harnesses.includes(h.id)), workspaces: WORKSPACES, features: ["agents"] });

async function tree(browser) {
  const dir = join(root, `view-tree-${Date.now()}`);
  const s = await stack(dir);
  try {
    const { context, page } = await phone(browser, s);
    await pair(page, s.codes.device);
    const cookie = await cookieHeader(context);
    const { node: n1, token } = await s.claimNode("laptop");
    const one = await FakeNode.connect(s.url, token, n1);
    await one.hello("laptop", agentCaps(["claude-code", "codex"]));
    const two = await secondNode(s, cookie, "n2", agentCaps(["codex"]));
    const created = await http(s, cookie, "/api/sessions", { client_request_id: `crq-${ulid()}`, prompt: "lead the tree", node: n1, nodes: "any", harness: "claude-code", model: "deepseek-flash", repo: REMOTE, approval_floor: "none" });
    const rootId = created.body.session;
    one.ack(await one.job(rootId));
    await one.emit(rootId, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
    const spawn = await one.coord(rootId, "agents__spawn", { name: "far", harness: "codex", model: "deepseek-flash", workspace: "fork", node: "n2", brief: { goal: "help", acceptance: [{ id: "c1", text: "done" }], report: "one line" } }, undefined, 30_000, { repo: "app", base: "0123456789abcdef0123456789abcdef01234567" });
    expect("tree_spawn", spawn.ok, spawn.text);
    const child = spawn.data?.session;
    two.fake.ack(await two.fake.job(child));
    await two.fake.emit(child, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
    await page.goto(`/trees/${rootId.slice("session:".length)}`);
    await page.locator("[data-testid=tree-agent][data-name=far][data-node]:not([data-node=''])").waitFor();
    const rows = await page.locator("[data-testid=tree-agent]").evaluateAll((els) => els.map((e) => [e.dataset.name, e.dataset.node, e.querySelector("[data-testid=agent-node]")?.textContent ?? ""]));
    await page.screenshot({ path: join(shots, "10-tree-machines.png"), fullPage: true });
    const shown = rows.find(([name]) => name === "far");
    const agentNodeShown = shown?.[1] === two.node && shown?.[2] === "n2" && rows.find(([name]) => name === "root")?.[2] === "laptop";
    observe("tree_agents", rows.map(([name, , label]) => `${name}=${label}`).join(" "));
    observe("agent_node_shown", agentNodeShown);
    expect("agent_node_shown", agentNodeShown, JSON.stringify(rows));
    await page.goto(`/s/${child.slice("session:".length)}`);
    await page.locator("[data-testid=block-placement]").waitFor();
    const block = await page.locator("[data-testid=block-placement]").evaluate((e) => [e.dataset.node, e.dataset.reason]);
    const header = await page.getByTestId("session-node").textContent();
    observe("placement_block", `${block[1]} on ${header}`);
    expect("placement_block", block[0] === two.node && block[1] === "requested" && header === "n2", JSON.stringify([block, header]));
    await page.screenshot({ path: join(shots, "11-session-placement.png") });
    expect("tree_overflow", (await overflow(page)) <= 0);
    one.close();
    two.fake.close();
    await context.close();
  } finally {
    await s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function machines(browser) {
  const dir = join(root, `view-machines-${Date.now()}`);
  const s = await stack(dir);
  try {
    const { context, page } = await phone(browser, s);
    await pair(page, s.codes.device);
    const cookie = await cookieHeader(context);
    const { node: n1, token } = await s.claimNode("n1");
    const one = await FakeNode.connect(s.url, token, n1);
    await one.hello("n1", agentCaps(["claude-code", "codex", "dsh", "opencode"]));
    const two = await secondNode(s, cookie, "n2", agentCaps(["codex"]));
    two.fake.close();
    await two.fake.closed;
    const created = await http(s, cookie, "/api/sessions", { client_request_id: `crq-${ulid()}`, prompt: "work", node: n1, harness: "claude-code", model: "deepseek-flash", repo: { provider: "node_local", node: n1, name: "scratch" }, approval_floor: "none" });
    one.ack(await one.job(created.body.session));
    await page.goto("/machines");
    await page.locator("[data-testid=machine][data-name=n2][data-online=false]").waitFor();
    await page.locator("[data-testid=machine][data-name=n1][data-online=true][data-live='1']").waitFor();
    const rows = await page.locator("[data-testid=machine]").evaluateAll((els) => els.map((e) => ({ ...e.dataset })));
    await page.locator("[data-testid=machine][data-name=n1] .machine-head").click();
    await page.locator("[data-testid=machine-agent]").waitFor();
    const agent = await page.getByTestId("machine-agent").getAttribute("data-session");
    await page.locator("[data-testid=machine][data-name=n1] [data-testid=machine-workspace][data-provider=container]").click();
    const detail = await page.locator("[data-testid=machine][data-name=n1] .detail").textContent();
    await page.screenshot({ path: join(shots, "12-machines.png"), fullPage: true });
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    observe("machines", rows.map((r) => `${r.name}=${r.online === "true" ? "online" : "offline"}`).join(" "));
    observe("machine_capabilities", `n1 harnesses=${by.n1?.harnesses} workspaces=${by.n1?.workspaces}`);
    observe("machine_agent", agent === created.body.session);
    expect("machines", by.n1?.online === "true" && by.n2?.online === "false", JSON.stringify(rows));
    expect("machine_capabilities", by.n1?.harnesses === "claude-code,codex,dsh,opencode" && by.n1?.workspaces === "git-worktree,repo", JSON.stringify(by.n1));
    expect("machine_agent", agent === created.body.session);
    expect("machine_workspace_detail", Boolean(detail?.includes("no image")), detail ?? "");
    expect("machines_overflow", (await overflow(page)) <= 0);
    one.close();
    await context.close();
  } finally {
    await s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Adds R to L's set and waits until it has caught up. */
async function replicate(L, R, cookie) {
  const rep = await http(L, cookie, "/api/replication/deployments", { url: R.url, sync: null, client_request_id: `crq-${ulid()}` });
  expect("replicate", rep.status === 200, JSON.stringify(rep.body));
  const deadline = Date.now() + 40_000;
  for (;;) {
    const st = (await http(L, cookie, "/api/replication")).body;
    if (st.deployments?.length > 1 && st.deployments.every((d) => d.lag_entries === 0)) return;
    if (Date.now() > deadline) throw new Error(`replica never caught up: ${JSON.stringify(st)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function replication(browser) {
  const dir = join(root, `view-replication-${Date.now()}`);
  const L = await stack(dir, { env: deploymentEnv("local", 1) });
  const R = await stack(dir, { capnp: L.capnp, env: deploymentEnv("cf", 2) });
  try {
    const { context, page } = await phone(browser, L);
    await pair(page, L.codes.device);
    const cookie = await cookieHeader(context);
    await replicate(L, R, cookie);

    const handoffPosts = [];
    page.on("request", (r) => r.method() === "POST" && r.url().endsWith("/api/replication/handoff") && handoffPosts.push(r.url()));
    await page.goto("/replication");
    await page.locator("[data-testid=repl-self][data-role=primary]").waitFor();
    await page.locator("[data-testid=repl-deployment][data-cp=cf]").waitFor();
    const sync = await page.locator("[data-testid=repl-deployment][data-sync=true]").getAttribute("data-cp");
    observe("sync_replica_marked", sync);
    expect("sync_replica_marked", sync === "cf", String(sync));
    await page.locator("[data-testid=repl-handoff][data-to=cf]").click();
    await page.getByTestId("repl-confirm").waitFor();
    await page.screenshot({ path: join(shots, "13-replication-confirm.png") });
    const afterOneTap = handoffPosts.length;
    observe("handoff_confirm_needed_two_taps", afterOneTap === 0);
    expect("handoff_confirm_needed_two_taps", afterOneTap === 0);
    await page.locator("[data-testid=repl-confirm-sheet] .btn.secondary").click();

    await page.goto("/settings");
    await page.locator("[data-testid=mint-login-link][data-cp=cf]").click();
    const link = await page.getByTestId("login-link-url").getAttribute("href");
    const ticket = link.slice(link.indexOf("#login=") + "#login=".length);
    const phone2 = await phone(browser, R);
    await phone2.page.goto(link);
    const opened = await phone2.page.getByTestId("read-only-banner").waitFor({ timeout: 15_000 }).then(() => true, () => false);
    observe("login_link_opens_replica", opened);
    expect("login_link_opens_replica", opened);
    const banner = opened ? await phone2.page.getByTestId("read-only-banner").getAttribute("data-primary") : null;
    observe("read_only_banner_on_replica", banner === "local");
    expect("read_only_banner_on_replica", banner === "local", String(banner));
    const newTaskDisabled = await phone2.page.getByTestId("new-task").isDisabled();
    observe("new_task_disabled_on_replica", newTaskDisabled);
    expect("new_task_disabled_on_replica", newTaskDisabled);
    await phone2.page.screenshot({ path: join(shots, "14-replica-read-only.png") });
    const second = await fetch(`${R.url}/api/login`, { method: "POST", headers: { "content-type": "application/json", origin: R.url }, body: JSON.stringify({ ticket }) });
    observe("login_link_second_use", second.status);
    expect("login_link_second_use", second.status === 401, String(second.status));
    expect("link_not_in_address_bar", !phone2.page.url().includes("#login="), phone2.page.url());

    await phone2.page.goto("/replication");
    await phone2.page.locator("[data-testid=repl-self][data-role=replica]").waitFor();
    await phone2.page.getByTestId("repl-force").waitFor();
    const force = await phone2.page.getByTestId("repl-force").evaluate((e) => [e.dataset.enabled, e.disabled]);
    observe("force_disabled_while_primary_reachable", force[0] === "false" && force[1] === true);
    expect("force_disabled_while_primary_reachable", force[0] === "false" && force[1] === true, JSON.stringify(force));
    await phone2.page.screenshot({ path: join(shots, "15-replica-replication.png"), fullPage: true });
    expect("replication_overflow", (await overflow(phone2.page)) <= 0);
    await phone2.context.close();
    await context.close();
  } finally {
    await R.stop();
    await L.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A GitHub source and one signed issue comment replayed into it, which opens a work item. */
async function workItem(s, cookie, body, url = "https://github.com/acme/app/issues/42#issuecomment-7") {
  const source = { kind: "github_source", name: "gh", repo: "acme/app", events: ["issue_comment"], trigger: "/alethio", allow_authors: ["octocat"] };
  expect("source_put", (await http(s, cookie, "/api/registry/items/github_source/gh", source, "PUT")).status === 200);
  const { secret } = (await http(s, cookie, "/api/sources/gh/secret", {})).body;
  const raw = Buffer.from(
    JSON.stringify({
      action: "created",
      repository: { full_name: "acme/app" },
      issue: { number: 42, title: "Tabs are dropped" },
      comment: { body, html_url: url, user: { login: "octocat" } },
    }),
  );
  const { createHmac, randomUUID } = await import("node:crypto");
  const hook = await fetch(`${s.url}/hooks/github/gh`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": "issue_comment", "x-github-delivery": randomUUID(), "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` },
    body: raw,
  });
  return { hook, outcome: await hook.json() };
}

async function inbox(browser) {
  const dir = join(root, `view-inbox-${Date.now()}`);
  const s = await stack(dir, { env: deploymentEnv("local", 1) });
  try {
    const { context, page } = await phone(browser, s);
    await pair(page, s.codes.device);
    const cookie = await cookieHeader(context);
    const { hook, outcome } = await workItem(s, cookie, "/alethio keep tabs in the parser\nand add a test");
    expect("webhook_accepted", hook.status === 202 && outcome.accepted === true, JSON.stringify(outcome));
    await page.goto("/inbox");
    await page.locator("[data-testid=work-item]").waitFor();
    const id = await page.getByTestId("work-item").getAttribute("data-id");
    observe("work_item_listed", id);
    expect("work_item_listed", id === outcome.work_item, `${id} vs ${outcome.work_item}`);
    await page.locator("[data-testid=work-item] .machine-head").click();
    await page.screenshot({ path: join(shots, "16-inbox.png"), fullPage: true });
    await page.getByTestId("work-item-start").click();
    const prompt = await page.getByTestId("prompt").inputValue();
    observe("work_item_start_prefills", prompt.startsWith("keep tabs in the parser"));
    expect("work_item_start_prefills", prompt.startsWith("keep tabs in the parser"), prompt);
    expect("inbox_overflow", (await overflow(page)) <= 0);
    await context.close();
  } finally {
    await s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Controls a view credential must never be offered: each would be a 403 view_only. */
const ACTIONS = ["new-task", "new-task-sheet", "approval-option", "stop", "kill-agent", "mint-pair-link", "mint-login-link", "work-item-start", "work-item-dismiss", "repl-handoff", "repl-make-sync", "repl-force", "repl-confirm"];
const actionCount = (page) => page.evaluate((ids) => ids.reduce((n, id) => n + document.querySelectorAll(`[data-testid="${id}"]`).length, 0), ACTIONS);

/** A node whose harnesses are mid-probe (M5 §1.4): codex on its first probe, dsh waiting to retry, claude-code ready. */
function probingCaps(codex = { state: "broken", probe: { attempt: 0, next_at: null, last_error: null } }) {
  const harnesses = AGENT_CAPABILITIES.harnesses.map((h) => {
    if (h.id === "codex") return { ...h, state: codex.state, detail: codex.state === "ready" ? null : "probing", ...(codex.probe ? { probe: codex.probe } : {}) };
    if (h.id === "dsh") return { ...h, state: "broken", detail: "initialize timed out after 30 s", probe: { attempt: 1, next_at: new Date(Date.now() + 60_000).toISOString(), last_error: "initialize timed out after 30 s" } };
    return h;
  });
  return { ...AGENT_CAPABILITIES, harnesses, workspaces: WORKSPACES, features: ["agents", "capabilities"] };
}

/** A session on `fake` started by the phone's cookie, its node events sent, an approval left pending. */
async function pendingSession(s, cookie, fake, node, tool, o = {}) {
  const created = await http(s, cookie, "/api/sessions", { client_request_id: `crq-${ulid()}`, prompt: o.prompt ?? "write the notes", node, harness: "claude-code", model: "deepseek-flash", repo: REMOTE, ...(o.conversation ? { conversation: true } : {}) });
  if (created.status !== 200) throw new Error(`create: ${created.status} ${JSON.stringify(created.body)}`);
  const sid = created.body.session;
  fake.ack(await fake.job(sid));
  const ev = nodeScript(node, sid);
  const send = async (e) => {
    const r = await fake.batch(sid, [e]);
    if (r.t !== "ack") throw new Error(`node batch rejected: ${JSON.stringify(r)}`);
  };
  await send(ev("status", { state: "starting" }));
  await send(ev("status", { state: "running" }));
  for (const [type, payload] of o.before ?? []) await send(ev(type, typeof payload === "function" ? payload(sid) : payload));
  await send(ev("tool_call", { tool_call_id: "toolu_1", op: "create", title: o.title ?? "Write notes.md", kind: "edit", status: "pending", raw_input: tool, raw: {} }));
  const request = `apr_${ulid()}`;
  await send(ev("approval_request", { request_id: request, tool_call_id: "toolu_1", options: OPTIONS, raw: {} }));
  return { sid, ulid: sid.slice("session:".length), request };
}

async function desktop(browser) {
  const dir = join(root, `view-desktop-${Date.now()}`);
  const s = await stack(dir);
  try {
    const ph = await phone(browser, s);
    await pair(ph.page, s.codes.device);
    const cookie = await cookieHeader(ph.context);
    const { node, token } = await s.claimNode("laptop");
    const fake = await FakeNode.connect(s.url, token, node);
    const welcome = await fake.hello("laptop", probingCaps());
    expect("welcome_capability_updates", welcome.capability_updates === true, JSON.stringify(welcome));
    const work = await pendingSession(s, cookie, fake, node, { file_path: "notes.md", content: "one\ntwo\n" });

    const desk = await browser.newContext({ viewport: { width: 1200, height: 800 }, baseURL: s.url });
    const page = await desk.newPage();
    const forbidden = [];
    page.on("response", (r) => {
      if (r.status() === 403) forbidden.push(new URL(r.url()).pathname);
    });
    page.on("pageerror", (e) => failures.push(`desktop page error: ${e.message}`));
    await claimInto(desk, s, s.codes.viewer, "viewer", "Desktop");
    await page.goto("/");
    await page.getByTestId("view-only-banner").waitFor();
    const me = await page.evaluate(async () => (await fetch("/api/me")).json());
    observe("viewer_claimed_outside_page", `${me.kind} ${JSON.stringify(me.permissions)}`);
    expect("viewer_claimed_outside_page", me.kind === "viewer" && JSON.stringify(me.permissions) === '["read"]', JSON.stringify(me));
    expect("root_scope_view", (await page.evaluate(() => document.documentElement.dataset.scope)) === "view");
    await page.reload();
    await page.getByTestId("view-only-banner").waitFor();
    expect("viewer_survives_reload", true);

    const counts = {};
    const visit = async (name, path, ready) => {
      await page.goto(path);
      await page.locator(ready).first().waitFor();
      counts[name] = await actionCount(page);
      await page.screenshot({ path: join(shots, `desktop-${name}.png`) });
    };
    await visit("sessions", "/", "[data-testid=session-row]");
    await visit("session", `/s/${work.ulid}`, "[data-testid=approve-on-phone]");
    const approveShown = (await page.getByTestId("approve-on-phone").isVisible()) && (await page.getByTestId("approve-on-phone").getAttribute("data-reason")) === "view";
    await visit("tree", `/trees/${work.ulid}`, "[data-testid=tree-agent]");
    await visit("machines", "/machines", "[data-testid=machine]");
    await visit("settings", "/settings", "[data-testid=harness-row]");
    await visit("inbox", "/inbox", "[data-testid=inbox]");
    await visit("new", "/new", "[data-testid=view-only-banner]");
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    observe("view_mode_actions_rendered", total);
    expect("view_mode_actions_rendered", total === 0, JSON.stringify(counts));
    observe("approve_on_phone_shown", approveShown);
    expect("approve_on_phone_shown", approveShown);
    observe("viewer_403_responses", forbidden.length);
    expect("viewer_403_responses", forbidden.length === 0, forbidden.join(","));

    await ph.page.goto(`/s/${work.ulid}`);
    await ph.page.locator(`[data-testid=approval-card][data-request-id="${work.request}"] [data-testid=approval-option]`).first().waitFor();
    const phoneActions = await actionCount(ph.page);
    observe("phone_actions_rendered", phoneActions);
    expect("phone_actions_rendered", phoneActions > 0, "the selectors find the phone's controls");

    await page.goto("/machines");
    const chips = async () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-testid=harness-chip]")].map((e) => [e.dataset.harness, e.dataset.view])));
    await page.locator("[data-testid=harness-chip][data-harness=dsh][data-view=retrying]").waitFor();
    const views = await chips();
    const shown = ["codex", "dsh", "claude-code"].map((h) => views[h]).join(",");
    observe("harness_view", shown);
    expect("harness_view", shown === "starting,retrying,ready", JSON.stringify(views));
    fake.capabilities(probingCaps({ state: "ready", probe: { attempt: 1, next_at: null, last_error: null } }));
    await page.locator("[data-testid=harness-chip][data-harness=codex][data-view=ready]").waitFor({ timeout: 10_000 });
    observe("harness_view_after_frame", (await chips()).codex);
    await page.screenshot({ path: join(shots, "desktop-machines-probed.png") });

    const minted = await http(s, cookie, "/api/pair/codes", { kind: "device" });
    const fresh = await phone(browser, s);
    await fresh.page.goto(`/#pair=${minted.body.code}`);
    await fresh.page.getByTestId("pair-code").waitFor();
    const typed = (await fresh.page.getByTestId("pair-code").inputValue()).replace(/\D/g, "");
    const prefilled = typed === minted.body.code.replace(/\D/g, "") && (await fresh.page.evaluate(() => location.hash)) === "";
    observe("pair_fragment_prefills", prefilled);
    expect("pair_fragment_prefills", prefilled, typed);
    await fresh.page.getByTestId("pair-submit").click();
    await fresh.page.getByTestId("new-task").waitFor();
    expect("pair_fragment_pairs", (await fresh.page.evaluate(async () => (await fetch("/api/me")).json())).scope === "full");

    const spare = (await http(s, cookie, "/api/pair/codes", { kind: "viewer" })).body.code;
    await ph.page.goto(`/#view=${spare}`);
    await ph.page.getByTestId("new-task").waitFor();
    const phoneScope = (await ph.page.evaluate(async () => (await fetch("/api/me")).json())).scope;
    const spareClaim = await fetch(`${s.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: s.url }, body: JSON.stringify({ code: spare, kind: "viewer", name: "x" }) });
    observe("view_fragment_claims_nothing", `scope=${phoneScope} code_unused=${spareClaim.status === 200}`);
    expect("view_fragment_claims_nothing", phoneScope === "full" && spareClaim.status === 200);

    fake.close();
    await Promise.all([ph.context.close(), desk.close(), fresh.context.close()]);
  } finally {
    await s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function picker(browser) {
  const dir = join(root, `view-picker-${Date.now()}`);
  const s = await stack(dir);
  try {
    const { context, page } = await phone(browser, s);
    await pair(page, s.codes.device);
    const cookie = await cookieHeader(context);
    const { node, token } = await s.claimNode("laptop");
    const fake = await FakeNode.connect(s.url, token, node);
    const harnesses = ["codex", "pi", "dsh"];
    const caps = (state) => withLogins(agentCaps(harnesses), Object.fromEntries(harnesses.map((h) => [h, [loginOffer(state, ["gpt-5-codex", "gpt-5"])]])));
    await fake.hello("laptop", caps("signed_in"));
    await fake.ping();
    const offered = async (state) => {
      const until = Date.now() + 10_000;
      for (;;) {
        const nodes = (await http(s, cookie, "/api/nodes")).body;
        if (nodes[0]?.capabilities.harnesses.find((h) => h.id === "codex")?.logins?.[0]?.state === state) return;
        if (Date.now() > until) throw new Error(`the control plane never showed ${state}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    const WORDS = {
      signed_out: "Sign in on laptop's Alethio window",
      expired: "Sign-in expired on laptop",
      not_eligible: "ChatGPT plan usage is not available for this account. Check Usage in your ChatGPT settings.",
      unavailable: "No models available on laptop right now",
      no_sandbox: "Not available on Linux yet",
    };
    const seen = { groups: [], reasons: [], noKey: false };
    const readNewTask = async (size) => {
      await page.setViewportSize(size);
      await page.goto("/new");
      await openModelPicker(page);
      await page.locator("[data-testid=model-group][data-source=openai]").waitFor();
      return page.evaluate(() => ({
        groups: [...document.querySelectorAll("[data-testid=model-group]")].map((g) => g.dataset.source),
        enabled: Object.fromEntries([...document.querySelectorAll("[data-testid=model-group]")].map((g) => [g.dataset.source, g.dataset.enabled])),
        reasons: [...document.querySelectorAll("[data-testid=model-group-reason]")].map((r) => [r.dataset.reason, r.textContent]),
        chips: [...document.querySelectorAll("[data-testid=model-group] [data-value]")].map((c) => `${c.dataset.source}:${c.dataset.value}`),
        note: document.querySelector("[data-testid=model-group-note]")?.textContent,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }));
    };
    for (const state of ["signed_in", ...Object.keys(WORDS)]) {
      fake.capabilities(caps(state));
      await offered(state);
      for (const size of WIDTHS) {
        const at = `${state} ${size.width}x${size.height}`;
        const got = await readNewTask(size);
        await page.screenshot({ path: join(shots, `12-picker-${state}-${size.width}.png`) });
        expect(`picker_groups ${at}`, got.groups.join(",") === "gateway,openai", got.groups.join(","));
        expect(`picker_overflow ${at}`, got.overflow <= 0, String(got.overflow));
        expect(`picker_note ${at}`, got.note === "Using ChatGPT plan", String(got.note));
        if (state === "signed_in") {
          for (const c of ["openai:gpt-5-codex", "openai:gpt-5"]) expect(`picker_chip ${at}`, got.chips.includes(c), got.chips.join(","));
          if (!seen.groups.length) seen.groups = got.groups;
        } else {
          const login = got.reasons.filter(([code]) => code !== "no_key");
          expect(`picker_reason ${at}`, got.enabled.openai === "false" && login.length === 1 && login[0][0] === state && login[0][1] === WORDS[state] && !got.chips.some((c) => c.startsWith("openai:")), JSON.stringify(got));
          if (!seen.reasons.includes(state)) seen.reasons.push(state);
        }
        if (got.reasons.some(([code]) => code === "no_key")) seen.noKey = true;
      }
    }
    console.log(`OBSERVE picker groups=${seen.groups.join(",")} widths=${WIDTHS.map((w) => `${w.width}x${w.height}`).join(",")} reasons=${[...seen.reasons, ...(seen.noKey ? ["no_key"] : [])].join(",")}`);

    fake.capabilities(caps("signed_in"));
    await offered("signed_in");
    await page.setViewportSize(WIDTHS[0]);
    await page.goto("/new");
    await page.locator("[data-testid=model-group][data-source=openai] [data-value=gpt-5]").click();
    await page.getByTestId("prompt").fill("create hello.txt containing hi");
    await page.locator("[data-testid=start]:not([disabled])").click();
    await page.getByTestId("login-first-use").waitFor();
    const asked = await page.getByTestId("login-first-use").innerText();
    await page.screenshot({ path: join(shots, "13-picker-first-use.png") });
    await page.getByTestId("login-first-use-confirm").click();
    const job = await fake.job(undefined, 10_000);
    fake.ack(job);
    await page.getByTestId("session").waitFor();
    await fake.emit(job.session, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
    await page.getByTestId("session-source").waitFor();
    const head = await page.getByTestId("session-head").innerText();
    await page.screenshot({ path: join(shots, "14-session-plan.png") });
    const source = job.body.kind === "start_session" ? job.body.source : undefined;
    observe("picker_start", `job source ${JSON.stringify(source)}, asked first_use ${asked.includes("You're using your ChatGPT plan") && asked.includes("Got it")}, header ${JSON.stringify(head.replace(/\s+/g, " "))}`);
    expect("picker_job_source", JSON.stringify(source) === JSON.stringify({ kind: "login", provider: "openai" }) && job.body.model === "gpt-5", JSON.stringify(job.body));
    expect("picker_first_use", asked.includes("You're using your ChatGPT plan") && asked.includes("Eligible usage in this app uses your ChatGPT plan.") && asked.includes("Got it"), asked);
    expect("picker_session_header", head.includes("Using ChatGPT plan") && head.includes("Manage usage") && head.includes("0 plan calls"), head);
    fake.close();
    await context.close();
  } finally {
    await s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

const HOSTILE_IMG = `<img src=x onerror="window.__pwned=1">`;
const HOSTILE = `${HOSTILE_IMG}<script>window.__pwned=1</script><a href="javascript:window.__pwned=1">j</a> cp://localhost/api/me`;
const PARITY_KINDS = {
  device: ["act", "approve", "grant", "read", "settings"],
  desktop_phone_only: ["act", "read"],
  desktop: ["act", "approve", "grant", "read"],
  viewer: ["read"],
};

async function parity(browser) {
  const dir = join(root, `view-parity-${Date.now()}`);
  const L = await stack(dir, { env: deploymentEnv("local", 1) });
  const R = await stack(dir, { capnp: L.capnp, env: deploymentEnv("cf", 2) });
  const T = await stack(dir, { capnp: L.capnp, env: deploymentEnv("t3", 3) });
  const contexts = [];
  const context = async (s) => {
    const c = await browser.newContext({ viewport: WIDTHS[0], baseURL: s.url });
    await c.addInitScript(CSP_COUNTER);
    contexts.push(c);
    const page = await c.newPage();
    page.on("pageerror", (e) => failures.push(`parity page error: ${e.message}`));
    return { c, page };
  };
  try {
    const csp = readFileSync(join(import.meta.dirname, "../csp.txt"), "utf8").trim();
    const served = { index: (await fetch(`${L.url}/`)).headers.get("content-security-policy"), session: (await fetch(`${L.url}/s/01JC0000000000000000000000`)).headers.get("content-security-policy"), js: (await fetch(`${L.url}/app.js`)).headers.get("content-security-policy") };
    observe("parity_csp_header", Object.entries(served).map(([k, v]) => `${k}=${v === csp}`).join(" "));
    expect("parity_csp_header", Object.values(served).every((v) => v === csp), JSON.stringify(served));

    const dev = await context(L);
    const phoneCookie = await claimInto(dev.c, L, L.codes.device, "device", "Phone");
    const view = await context(L);
    await claimInto(view.c, L, L.codes.viewer, "viewer", "Shared screen");
    const desk = await context(L);
    const deskCode = await http(L, phoneCookie, "/api/pair/codes", { kind: "desktop" });
    if (deskCode.status !== 200) throw new Error(`desktop code: ${deskCode.status} ${JSON.stringify(deskCode.body)}`);
    await claimInto(desk.c, L, deskCode.body.code, "desktop", "Desktop");

    const { node, token } = await L.claimNode("laptop");
    const fake = await FakeNode.connect(L.url, token, node);
    await fake.hello("laptop", withLogins(agentCaps(["claude-code", "codex", "pi", "dsh"]), { codex: [loginOffer("unavailable")] }));
    const work = await pendingSession(L, phoneCookie, fake, node, { file_path: `${HOSTILE_IMG}.md`, content: `content ${HOSTILE}` }, {
      prompt: `prompt ${HOSTILE}`,
      conversation: true,
      title: `title ${HOSTILE_IMG}`,
      before: [
        ["message_chunk", { channel: "answer", text: `answer ${HOSTILE}`, parts: 1, meta: [null] }],
        ["message_chunk", { channel: "thought", text: `thought ${HOSTILE}`, parts: 1, meta: [null] }],
        ["error", { where: "hub", message: `error ${HOSTILE}`, raw: null }],
        [
          "workspace",
          (sid) => ({
            op: "checkpoint",
            node,
            repo: REMOTE,
            branch: `alethio/${sid.slice("session:".length)}`,
            commit: "3f1c2a9d0b7e4c6a8f5d2e1b0c9a8f7e6d5c4b3a",
            parent: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
            files_changed: 1,
            agent_commits: 0,
            trailers: { agent_session: sid, causation_id: `${node}/ev_${ulid()}`, harness: "claude-code", model: "deepseek-flash" },
          }),
        ],
      ],
    });
    const { outcome } = await workItem(L, phoneCookie, `/alethio ${HOSTILE}`);
    expect("parity_work_item", outcome.accepted === true, JSON.stringify(outcome));
    await replicate(L, R, phoneCookie);
    await replicate(L, T, phoneCookie);
    const conv = (await http(L, phoneCookie, "/api/sessions")).body.find((x) => x.session === work.sid)?.conversation;
    expect("parity_conversation_seeded", !!conv, JSON.stringify(conv));

    const total = emptyTotal();
    const params = { session: work.ulid, tree: work.ulid };
    const data = ["pending approval", "conversation", "live agent", "replicated", "peer replica", "work item", "unavailable login", "recorded checkpoint", "paired machine"];
    const run = async (label, page, o = {}) => {
      await page.goto("/");
      const me = o.unpaired ? null : await page.evaluate(async () => (await fetch("/api/me")).json());
      if (!o.unpaired) expect(`parity_permissions_${label}`, JSON.stringify(me.permissions) === JSON.stringify(PARITY_KINDS[label.split("@")[0]]), JSON.stringify(me));
      const w = await walk(playwrightDriver(page), { label, permissions: me?.permissions ?? [], data: o.data ?? data, params, unpaired: !!o.unpaired, ...(o.only ? { only: o.only } : {}) });
      add(total, w);
    };
    await run("device", dev.page);
    await run("desktop_phone_only", desk.page);
    await run("viewer", view.page);
    const off = await http(L, phoneCookie, "/api/me/settings", { approvals_from_phone_only: false }, "PUT");
    expect("parity_setting_off", off.status === 200 || off.status === 204, JSON.stringify(off));
    await run("desktop", desk.page);
    const bare = await context(L);
    await run("unpaired", bare.page, { unpaired: true });

    // The sync replica's own Replication screen, reached with a login link: Force-promote.
    const link = (await http(L, phoneCookie, "/api/me/links", { cp: "cf" })).body.link;
    const rep = await context(R);
    await rep.page.goto(link);
    await rep.page.getByTestId("read-only-banner").waitFor({ timeout: 15_000 });
    await run("device@cf", rep.page, { only: ["replication"], data: ["sync replica"] });

    // The sync replica gone: the primary pauses claims and offers to make the other replica sync.
    await R.kill();
    const paused = Date.now() + 30_000;
    while (!(await http(L, phoneCookie, "/api/replication")).body.claims_paused) {
      if (Date.now() > paused) throw new Error("claims never paused with the sync replica down");
      await new Promise((r) => setTimeout(r, 200));
    }
    await run("device", dev.page, { only: ["replication"], data: ["claims paused"] });

    await dev.page.goto(`/s/${work.ulid}`);
    await dev.page.getByTestId("approval-card").waitFor();
    const inert = await dev.page.evaluate(() => ({ imgs: document.querySelectorAll("img").length, pwned: window.__pwned, shown: document.body.textContent.includes('<img src=x onerror="window.__pwned=1">') }));
    observe("parity_hostile_session", JSON.stringify(inert));
    expect("parity_hostile_session", inert.imgs === 0 && inert.pwned === undefined && inert.shown, JSON.stringify(inert));

    const listed = SCREENS.flatMap((s) => s.actions.filter((a) => !(a.when && DESKTOP_APP_WHEN[a.when])).map((a) => a.testid));
    const unchecked = listed.filter((id) => !total.covered.has(id));
    observe("parity_desktop_app_only", Object.keys(DESKTOP_APP_WHEN).join(","));
    console.log(
      `OBSERVE parity widths=${WIDTHS.map((w) => `${w.width}x${w.height}`).join(",")} kinds=${Object.keys(PARITY_KINDS).join(",")} screens=${total.screens.size} missing=${total.missing} hidden=${total.hidden} extra=${total.extra} csp_violations=${total.csp} ${unchecked.length ? `uncovered=${unchecked.join(",")}` : "covered"}`,
    );
    observe("parity_checked", `${total.checked} action checks, ${total.skipped} skipped by data`);
    for (const p of total.problems) console.log(`OBSERVE parity_problem: ${p}`);
    expect("parity", total.screens.size === SCREENS.length && total.missing + total.hidden + total.extra + total.csp === 0, total.problems.join("; "));
    expect("parity_covered", unchecked.length === 0, unchecked.join(","));
    fake.close();
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
    await T.stop();
    await R.stop();
    await L.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every sticky or fixed bar on the page: top bars need the top inset, bottom bars the bottom one. */
const barPadding = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("body *")].flatMap((e) => {
      const cs = getComputedStyle(e);
      if ((cs.position !== "sticky" && cs.position !== "fixed") || e.getBoundingClientRect().height === 0) return [];
      if (cs.top === "0px" && cs.bottom === "0px") return [];
      const edge = cs.top === "0px" ? "top" : cs.bottom === "0px" ? "bottom" : null;
      if (!edge) return [];
      const pad = parseFloat(edge === "top" ? cs.paddingTop : cs.paddingBottom);
      return [{ bar: `${e.tagName.toLowerCase()}.${[...e.classList].join(".")}`, edge, pad }];
    }),
  );

/** Text, icons and form fields drawn inside a safe-area inset: the top and sides with the page at its top, the bottom and sides with every scroller at its end. */
const insetIntrusions = (page, inset) =>
  page.evaluate(async (inset) => {
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const W = innerWidth;
    const H = innerHeight;
    const bands = { top: [0, 0, W, inset.top], bottom: [0, H - inset.bottom, W, H], left: [0, 0, inset.left, H], right: [W - inset.right, 0, W, H] };
    const found = new Map();
    const scan = (edges) => {
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        let el, rects;
        if (n.nodeType === Node.TEXT_NODE) {
          if (!n.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          el = n.parentElement;
          rects = [...range.getClientRects()];
        } else if (n.matches("svg, img")) {
          el = n;
          rects = [n.getBoundingClientRect()];
        } else if (n.matches("input:not([type=checkbox]):not([type=radio]), select, textarea")) {
          const r = n.getBoundingClientRect();
          const cs = getComputedStyle(n);
          const [l, t, rt, b] = ["Left", "Top", "Right", "Bottom"].map((k) => parseFloat(cs[`padding${k}`]) + parseFloat(cs[`border${k}Width`]));
          el = n;
          rects = [new DOMRect(r.left + l, r.top + t, r.width - l - rt, r.height - t - b)];
        } else if (n.matches("input")) {
          el = n;
          rects = [n.getBoundingClientRect()];
        } else continue;
        for (const r of rects)
          for (const edge of edges) {
            if (!inset[edge]) continue;
            const [x0, y0, x1, y1] = bands[edge];
            const [l, t, rt, b] = [Math.max(r.left, x0), Math.max(r.top, y0), Math.min(r.right, x1), Math.min(r.bottom, y1)];
            if (rt - l < 1 || b - t < 1) continue;
            const at = document.elementFromPoint((l + rt) / 2, (t + b) / 2);
            if (!at || !el.contains(at)) continue;
            const what = `${edge} ${el.tagName.toLowerCase()}.${[...el.classList].join(".")} "${el.textContent.trim().slice(0, 24)}"`;
            found.set(what, { what, edge, at: Math.round(edge === "top" ? r.top : edge === "bottom" ? H - r.bottom : edge === "left" ? r.left : W - r.right) });
          }
      }
    };
    await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {})));
    window.scrollTo(0, 0);
    await frame();
    scan(["top", "left", "right"]);
    window.scrollTo(0, document.documentElement.scrollHeight);
    for (const e of document.querySelectorAll("body *")) if (e.scrollHeight > e.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(e).overflowY)) e.scrollTop = e.scrollHeight;
    await frame();
    scan(["bottom", "left", "right"]);
    return [...found.values()];
  }, inset);

/** Where the content box of each edge-to-edge bar and screen body starts and ends, against the side insets. */
const SIDE_PADDED = [".topbar", ".row", ".phone-bottom-nav", ".page-header", ".session-head", ".timeline", ".session-statusbar", ".approval-screen-header", ".approval-screen-scroll", ".events-header", ".events-filters", ".events-scroll", ".new-task-column", ".high-header", ".high-recipes", ".high-footer", ".settings-navigation", ".settings-content", ".machines-body", ".tabs", ".high-task-aside", "[data-testid=tree-agent]", ".app-sidebar"];
const sidePadding = (page, inset) =>
  page.evaluate(
    ([inset, selectors]) =>
      selectors.flatMap((sel) =>
        [...document.querySelectorAll(sel)].flatMap((e) => {
          const r = e.getBoundingClientRect();
          if (r.width < 1 || r.height < 1 || r.right <= 0 || r.left >= innerWidth) return [];
          const cs = getComputedStyle(e);
          const left = r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
          const right = innerWidth - (r.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight));
          return [{ sel, left: Math.round(left), right: Math.round(right), ok: left >= inset.left - 0.5 && right >= inset.right - 0.5 }];
        }),
      ),
    [inset, SIDE_PADDED],
  );

/** Blocks cut by a max-height with hidden overflow whose text is longer than the cut, and whether a Show all is beside each. */
const cutBlocks = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("body *")].flatMap((e) => {
      const cs = getComputedStyle(e);
      if (cs.maxHeight === "none" || !["hidden", "clip"].includes(cs.overflowY) || e.scrollHeight <= e.clientHeight + 1) return [];
      return [{ cls: e.className, toggle: !!e.closest(".clip")?.querySelector(":scope > [data-testid=expand]") }];
    }),
  );

async function design(browser) {
  const dir = join(root, `view-design-${Date.now()}`);
  const s = await stack(dir);
  try {
    const ph = await phone(browser, s);
    const { page } = ph;
    const cdp = await ph.context.newCDPSession(page);
    await pair(page, s.codes.device);
    const cookie = await cookieHeader(ph.context);
    const { node, token } = await s.claimNode("laptop");
    const fake = await FakeNode.connect(s.url, token, node);
    await fake.hello("laptop", probingCaps());
    const long = Array.from({ length: 40 }, (_, i) => `line ${i + 1} of the notes, long enough to wrap on a phone screen at this width`).join("\n");
    const work = await pendingSession(s, cookie, fake, node, { file_path: "notes.md", content: long });

    await page.goto(`/s/${work.ulid}`);
    await page.getByTestId("approval-card").waitFor();
    const whole = await page.locator("[data-testid=approval-card] .approval-command pre").evaluate((e) => e.scrollHeight <= e.clientHeight + 1 && e.textContent.includes("line 40 of the notes"));
    observe("approval_shows_whole_input", whole);
    expect("approval_shows_whole_input", whole);
    await page.locator("[data-testid=tool-card] > summary").first().click();
    const clip = page.locator("[data-testid=tool-card] .clip").filter({ has: page.locator("[data-testid=expand]") }).first();
    await clip.getByTestId("expand").waitFor();
    const cut = await cutBlocks(page);
    const without = cut.filter((c) => !c.toggle).length;
    observe("cut_blocks_without_toggle", without);
    expect("cut_blocks_without_toggle", cut.length > 0 && without === 0, JSON.stringify(cut));
    await clip.getByTestId("expand").click();
    const fully = await clip.locator("pre").evaluate((e) => e.scrollHeight <= e.clientHeight + 1 && e.textContent.includes("line 40 of the notes"));
    observe("expanded_fully_visible", fully);
    expect("expanded_fully_visible", fully);
    await page.screenshot({ path: join(shots, "design-expanded.png") });

    const other = await secondNode(s, cookie, "n2", agentCaps(["codex"]));
    await page.goto("/new");
    const box = page.getByTestId("new-task-allow-machines");
    await box.waitFor();
    for (const width of [900, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const shown = (await box.isVisible()) && (await page.getByTestId("new-task-machines-note").isVisible());
      observe(`allow_machines_at_${width}`, shown);
      expect(`allow_machines_at_${width}`, shown);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const native = await page.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      const probe = document.createElement("span");
      probe.style.color = "var(--accent)";
      document.body.append(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      const box = getComputedStyle(document.querySelector("[data-testid=new-task-allow-machines]")).accentColor;
      const sel = document.createElement("select");
      sel.append(new Option("DeepSeek"), new Option("OpenRouter"));
      document.body.append(sel);
      const scs = getComputedStyle(sel);
      const out = { accent: box === accent ? "--accent" : box, scheme: root.colorScheme, selectPx: Math.round(sel.getBoundingClientRect().height), selectBg: scs.backgroundColor, selectAppearance: scs.appearance };
      sel.remove();
      return out;
    });
    observe("native_controls", `accent=${native.accent} color_scheme=${native.scheme} select_min_px=${native.selectPx}`);
    expect("native_controls", native.accent === "--accent" && native.scheme === "light" && native.selectPx >= 44 && native.selectAppearance === "none", JSON.stringify(native));
    await page.goto("/settings#general");
    await page.getByLabel("Classic appearance", { exact: true }).selectOption("system");
    await page.waitForFunction(() => !document.documentElement.dataset.preset && document.documentElement.dataset.theme);
    await page.goto("/new");
    await box.waitFor();
    const themes = {};
    for (const scheme of ["dark", "light"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForFunction((theme) => document.documentElement.dataset.theme === theme, scheme);
      themes[scheme] = await page.evaluate(() => {
        const sel = document.createElement("select");
        document.body.append(sel);
        const bg = getComputedStyle(sel).backgroundColor;
        sel.remove();
        return { body: getComputedStyle(document.body).backgroundColor, select: bg };
      });
    }
    observe("themes", `dark body=${themes.dark.body} select=${themes.dark.select}; light body=${themes.light.body} select=${themes.light.select}`);
    expect("themes", themes.dark.body !== themes.light.body && themes.dark.select !== themes.light.select, JSON.stringify(themes));
    await page.screenshot({ path: join(shots, "design-new-task-light.png") });
    await page.emulateMedia({ colorScheme: "dark" });

    const portrait = { top: 47, bottom: 34, left: 0, right: 0 };
    const landscapes = [
      { insets: { top: 0, bottom: 21, left: 47, right: 47 }, size: { width: 844, height: 390 } },
      { insets: { top: 0, bottom: 21, left: 59, right: 59 }, size: { width: 932, height: 430 } },
    ];
    const bars = [];
    const intrusions = [];
    const sideIntrusions = [];
    const sides = [];
    const screensToCheck = [
      ["sessions", "/", "[data-testid=session-row]"],
      ["new", "/new", "[data-testid=new-task-sheet]"],
      ["session", `/s/${work.ulid}`, "[data-testid=approval-card]"],
      ["approval", `/s/${work.ulid}/approval/pending`, "[data-testid=approval-option]"],
      ["events", `/s/${work.ulid}/events`, "[data-testid=events]"],
      ["high", "/high", "[data-testid=high-start]"],
      ["high-session", `/high/s/${work.ulid}`, "[data-testid=high-approval-option]"],
      ["tree", `/trees/${work.ulid}`, "[data-testid=tree-agent]"],
      ["machines", "/machines", "[data-testid=machine]"],
      ["settings", "/settings", "[data-testid=harness-row]"],
      ["inbox", "/inbox", "[data-testid=inbox]"],
      ["replication", "/replication", "[data-testid=replication]"],
    ];
    const open = async (style, path, ready) => {
      await page.goto(path);
      await page.locator(ready).first().waitFor();
      await page.waitForFunction((style) => document.documentElement.dataset.appearance === style, style);
    };
    const styles = ["original", "quiet", "low-light", "system"];
    for (const style of styles) {
      await page.evaluate((style) => localStorage.setItem("alethio.appearance", JSON.stringify({ style, textSize: "normal", spacing: "comfortable" })), style);
      for (const { insets, size, found } of [{ insets: portrait, size: { width: 390, height: 844 }, found: intrusions }, ...landscapes.map((l) => ({ ...l, found: sideIntrusions }))]) {
        const view = `${size.width}x${size.height}`;
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
        await page.setViewportSize(size);
        for (const [name, path, ready] of screensToCheck) {
          await open(style, path, ready);
          if (insets === portrait) for (const b of await barPadding(page)) bars.push({ style, screen: name, ...b, ok: b.pad >= portrait[b.edge] });
          for (const i of await insetIntrusions(page, insets)) found.push({ style, view, screen: name, ...i });
          if (insets !== portrait) for (const p of await sidePadding(page, insets)) sides.push({ style, view, screen: name, ...p });
        }
        if (size.width >= 900) continue;
        await open(style, "/", "[data-testid=session-row]");
        await page.getByRole("button", { name: "Open navigation" }).click();
        await page.locator(".navigation-open .app-sidebar").waitFor();
        for (const i of await insetIntrusions(page, insets)) found.push({ style, view, screen: "rail", ...i });
        if (insets !== portrait) for (const p of await sidePadding(page, insets)) if (p.sel === ".app-sidebar") sides.push({ style, view, screen: "rail", ...p });
      }
    }
    const padded = bars.filter((b) => b.ok).length;
    const barScreens = styles.flatMap((style) => ["tree", "machines", "inbox", "replication"].filter((n) => !bars.some((b) => b.style === style && b.screen === n && b.edge === "top")).map((n) => `${n} under ${style}`));
    observe("safe_area_bars", `${padded} of ${bars.length} padded; no top bar on ${barScreens.join(", ") || "none"}`);
    expect("safe_area_bars", barScreens.length === 0 && padded === bars.length, JSON.stringify({ unpadded: bars.filter((b) => !b.ok), barScreens }));
    observe("safe_area_content", `${intrusions.length} inside the portrait insets`);
    expect("safe_area_content", intrusions.length === 0, JSON.stringify(intrusions));
    const narrow = sides.filter((s) => !s.ok);
    const unmeasured = landscapes.flatMap(({ size }) => {
      const view = `${size.width}x${size.height}`;
      return SIDE_PADDED.filter((sel) => !(size.width >= 900 && sel === ".phone-bottom-nav") && !sides.some((s) => s.view === view && s.sel === sel)).map((sel) => `${sel} at ${view}`);
    });
    observe("landscape_insets", `${sides.length - narrow.length} of ${sides.length} side paddings clear; none measured for ${unmeasured.join(", ") || "none"}; ${sideIntrusions.length} inside the landscape insets`);
    expect("landscape_insets", unmeasured.length === 0 && narrow.length === 0 && sideIntrusions.length === 0, JSON.stringify({ narrow, unmeasured, sideIntrusions }));
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: portrait });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(shots, "design-safe-area.png") });

    const viewer = await phone(browser, s);
    await claimInto(viewer.context, s, (await http(s, cookie, "/api/pair/codes", { kind: "viewer" })).body.code, "viewer", "Shared screen");
    await viewer.page.goto("/");
    await viewer.page.getByTestId("view-only-banner").waitFor();
    const vcdp = await viewer.context.newCDPSession(viewer.page);
    await vcdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47, bottom: 34, left: 0, right: 0 } });
    const vbars = await barPadding(viewer.page);
    const vbanner = await viewer.page.getByTestId("view-only-banner").evaluate((e) => ({ gap: Math.round(innerHeight - e.getBoundingClientRect().bottom), pad: parseFloat(getComputedStyle(e).paddingBottom) }));
    const vintrusions = await insetIntrusions(viewer.page, portrait);
    observe("view_banner_safe_area", `banner ${vbanner.gap}px above the bottom, ${vbanner.pad}px padding; ${vintrusions.length} inside the insets`);
    expect("view_banner_safe_area", vbanner.gap === 0 && vbanner.pad >= portrait.bottom && vintrusions.length === 0 && vbars.every((b) => b.pad >= portrait[b.edge]), JSON.stringify({ vbanner, vintrusions, vbars }));

    fake.close();
    other.fake.close();
    await Promise.all([ph.context.close(), viewer.context.close()]);
  } finally {
    await s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

mkdirSync(shots, { recursive: true });
const browser = await chromium.launch();
try {
  if (runAll || flags.screens) await screens(browser);
  if (runAll || flags.settings) await settings(browser);
  if (runAll || flags.session) await session(browser);
  if (runAll || flags.tree) await tree(browser);
  if (runAll || flags.machines) await machines(browser);
  if (runAll || flags.picker) await picker(browser);
  if (runAll || flags.replication) await replication(browser);
  if (runAll || flags.inbox) await inbox(browser);
  if (runAll || flags.desktop) await desktop(browser);
  if (runAll || flags.design) await design(browser);
  if (runAll || flags.parity) await parity(browser);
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
