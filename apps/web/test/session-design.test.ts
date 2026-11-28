import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import type { Browser } from "playwright";
import { approvalRequest, chunk, ev, opening, REQ1, SESSION_ULID, status, tool } from "../../../packages/protocol/ts/test/events.ts";
import { me, pendingEvents, summary } from "./fixtures.ts";
import { bundle, launch, open, wireOf, type Bundle } from "./pwa.ts";

let browser: Browser;
let b: Bundle;
before(async () => {
  browser = await launch();
  const base = await bundle();
  const result = await build({
    stdin: {
      contents: `import {render} from 'preact';
        import {useState} from 'preact/hooks';
        import {PermissionsContext} from './scope.ts';
        import {SessionScreen} from './views/Session.tsx';
        import {EventsScreen} from './views/Events.tsx';
        import {ApprovalScreen} from './views/Approval.tsx';
        function Host() {
          const [path,setPath] = useState(location.pathname);
          const nav = (path) => {history.pushState(null,'',path); setPath(path)};
          const props={ulid:${JSON.stringify(SESSION_ULID)},nav,onUnauthorized:()=>{}};
          return <PermissionsContext.Provider value={{kind:'device',permissions:['read','act','approve','grant','settings'],refresh:()=>{}}}>
            <div class="test-frame">{path.includes('/events') ? <EventsScreen {...props}/> : path.includes('/approval') ? <ApprovalScreen {...props} requestId=${JSON.stringify(REQ1)}/> : <SessionScreen {...props}/>}</div>
          </PermissionsContext.Provider>
        }
        render(<Host/>,document.getElementById('app'));`,
      resolveDir: join(import.meta.dirname, "../src"),
      sourcefile: "session-design-host.tsx",
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    jsx: "automatic",
    jsxImportSource: "preact",
    logLevel: "warning",
  });
  b = { ...base, js: result.outputFiles[0]?.text ?? "", css: `${base.css}\n${readFileSync(join(import.meta.dirname, "../src/session.css"), "utf8")}\n.test-frame{height:100dvh}` };
});
after(() => browser?.close());

test("the conversation renders Markdown once and keeps the composer visible in a short window", async () => {
  const answer = "**Ready.** Check `retry.ts`.\n\n```sh\ngit status --short\n```\n\n<script>alert('injected')</script>\n\n[bad](javascript:alert)";
  const events = wireOf([...opening(), chunk(6, "answer", answer), ev(7, "result", { turn: 1, text: answer, stop_reason: "end_turn", checks: [] }), status(8, "idle", { turn: 1 })]);
  const s = await open(browser, b, { me: me("device"), sessions: [summary({ state: "idle", pending_approvals: 0, conversation: { turn: 1, max_turns: 32, ends_at: "2026-12-01T20:00:00Z" } })], events }, `/s/${SESSION_ULID}`, { width: 900, height: 520 });
  await s.page.getByTestId("session").filter({ has: s.page.locator(".markdown strong") }).waitFor();
  assert.equal(await s.page.locator(".answer strong").textContent(), "Ready.");
  assert.equal(await s.page.locator(".answer .markdown-code code").textContent(), "git status --short");
  assert.equal(await s.page.getByTestId("block-result").count(), 0);
  assert.equal(await s.page.locator(".answer script").count(), 0);
  assert.equal(await s.page.locator('.answer a[href^="javascript:"]').count(), 0);
  const composer = await s.page.getByTestId("composer").boundingBox();
  assert.ok(composer && composer.y >= 0 && composer.y + composer.height <= 520, JSON.stringify(composer));
  assert.deepEqual(s.errors, []);
  await s.close();
});

test("events retain full envelopes, filter by type, actor and payload, and export matching JSONL", async () => {
  const events = wireOf([...opening(), tool(6, "toolu_1", "create", { title: "Read retry.ts", kind: "read", raw_input: { file_path: "/src/retry.ts" } }), chunk(7, "answer", "Reading the retry code.")]);
  const s = await open(browser, b, { me: me("device"), sessions: [summary()], events }, `/s/${SESSION_ULID}/events`, { width: 1440, height: 900 });
  await s.page.getByTestId("event-row").last().waitFor();
  assert.equal(await s.page.getByTestId("event-row").count(), 7);
  await s.page.getByTestId("events-type").filter({ hasText: /^tool_call$/ }).click();
  assert.equal(await s.page.getByTestId("event-row").count(), 1);
  await s.page.getByTestId("events-search").fill("retry.ts");
  await s.page.getByTestId("events-actor").selectOption("agent claude-code");
  await s.page.getByTestId("event-row").locator("summary").click();
  const envelope = JSON.parse((await s.page.getByTestId("event-envelope").textContent()) ?? "{}");
  assert.equal(envelope.payload.raw_input.file_path, "/src/retry.ts");
  assert.equal(envelope.ts, "2026-11-05T10:00:00Z");
  const download = s.page.waitForEvent("download");
  await s.page.getByTestId("events-export").click();
  const saved = await (await download).path();
  assert.ok(saved);
  const exported = readFileSync(saved, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(exported.length, 1);
  assert.equal(exported[0].type, "tool_call");
  assert.equal(exported[0].payload.raw_input.file_path, "/src/retry.ts");
  await s.page.getByTestId("events-search").fill("missing-text");
  assert.equal(await s.page.getByTestId("event-row").count(), 0);
  assert.equal(await s.page.getByTestId("events-export").isDisabled(), true);
  assert.deepEqual(s.errors, []);
  await s.close();
});

test("a phone approval submits the recorded option and keeps actions reachable", async () => {
  const events = wireOf([...opening(), tool(6, "toolu_1", "create", { title: "Run tests", kind: "execute", raw_input: { command: "pnpm test", cwd: "/src/project" } }), approvalRequest(7, REQ1, "toolu_1")]);
  const s = await open(browser, b, { me: me("device"), sessions: [summary()], events, reply: { [`POST /api/sessions/${SESSION_ULID}/approvals`]: { status: 200, body: { seq: 8 } } } }, `/s/${SESSION_ULID}/approval/${REQ1}`, { width: 390, height: 650 });
  await s.page.getByRole("heading", { name: "Claude Code wants to run a command" }).waitFor();
  assert.match((await s.page.locator(".approval-command").textContent()) ?? "", /pnpm test/);
  assert.match((await s.page.locator(".approval-context").textContent()) ?? "", /\/src\/project/);
  const allow = s.page.getByTestId("approval-option").filter({ hasText: "Allow" });
  await allow.scrollIntoViewIfNeeded();
  const rect = await allow.boundingBox();
  assert.ok(rect && rect.y >= 0 && rect.y + rect.height <= 650, JSON.stringify(rect));
  await allow.click();
  assert.deepEqual(s.seen.filter((r) => r.method === "POST").map((r) => [r.path, r.body]), [[`/api/sessions/${SESSION_ULID}/approvals`, { request_id: REQ1, option_id: "allow" }]]);
  assert.deepEqual(s.errors, []);
  await s.close();
});

test("conversation to events navigation reuses its active stream", async () => {
  const s = await open(browser, b, { me: me("device"), sessions: [summary()], events: pendingEvents() }, `/s/${SESSION_ULID}`, { width: 1440, height: 900 });
  await s.page.getByTestId("session").filter({ has: s.page.getByTestId("approval-card") }).waitFor();
  let streams = 0;
  s.page.on("websocket", () => { streams++; });
  await s.page.getByTestId("session-events").click();
  await s.page.getByTestId("events").waitFor();
  assert.equal(await s.page.getByTestId("event-row").count(), 7);
  assert.equal(streams, 0, "switching projections must not open another session stream");
  await s.close();
});
