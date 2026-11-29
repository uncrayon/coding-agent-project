// The actions the parity walk leaves out (DESKTOP_APP_WHEN): they render only when transport() is
// "desktop", so this bundle forces it, as the desktop app's cp: window would.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import type { Browser } from "playwright";
import { ev, NODE, opening, status } from "../../../packages/protocol/ts/test/events.ts";
import { DESKTOP_APP_WHEN, SCREENS } from "../src/screens.ts";
import { me, SESSION_ULID, summary } from "./fixtures.ts";
import { node } from "./login-fixtures.ts";
import { bundle, launch, open, wireOf, type Bundle } from "./pwa.ts";

let browser: Browser;
let desktop: Bundle;
before(async () => {
  const [b, web] = await Promise.all([launch(), bundle()]);
  browser = b;
  const native = await build({
    entryPoints: [join(import.meta.dirname, "../src/main.tsx")], bundle: true, write: false, format: "esm", target: "es2022", jsx: "automatic", jsxImportSource: "preact", logLevel: "warning",
    plugins: [{ name: "native-transport-fixture", setup(build) {
      build.onLoad({ filter: /\/transport\.ts$/ }, ({ path }) => ({ contents: readFileSync(path, "utf8").replace('loc.protocol === "cp:"', "true"), loader: "ts" }));
    } }],
  });
  desktop = { ...web, native: true, js: native.outputFiles[0]?.text ?? "" };
});
after(() => browser?.close());

const EXERCISED = ["choose-project", "high-accept", "high-drop", "high-finish-review"];

test("every action only the desktop app renders is exercised here", () => {
  const exempt = new Set(SCREENS.flatMap((s) => s.actions.filter((a) => a.when && DESKTOP_APP_WHEN[a.when]).map((a) => a.testid)));
  assert.deepEqual([...exempt].sort(), [...EXERCISED].sort());
});

const project = (id: string, name: string) => ({ id, name, label: name, source: `/Users/me/${name}`, base: "c".repeat(40), status: "ready", source_branch: "main" });

for (const path of ["/new", "/high"]) {
  test(`${path}: choose-project lists the machine's projects and picks another folder`, async () => {
    const picked = project("proj_2", "picked");
    const screen = await open(browser, desktop, { me: me("desktop"), nodes: [node()], reply: {
      "GET /desktop/workspaces": { status: 200, body: { workspaces: [project("proj_1", "alethio")], node: NODE } },
      "POST /desktop/workspaces/pick": { status: 200, body: { cancelled: false, workspace: picked, node: NODE } },
    } }, path, { width: 1440, height: 900 });
    try {
      const select = screen.page.getByTestId("choose-project");
      await select.locator("option", { hasText: "alethio" }).waitFor({ state: "attached" });
      await select.selectOption("choose-folder");
      await screen.page.waitForFunction(() => (document.querySelector("[data-testid=choose-project]") as HTMLSelectElement | null)?.value === "proj_2");
      assert.equal(screen.seen.filter((r) => r.method === "POST" && r.path === "/desktop/workspaces/pick").length, 1);
      assert.deepEqual(screen.errors, []);
    } finally { await screen.close(); }
  });
}

const review = { state: "ready", source: "/Users/me/alethio", branch: `alethio/${SESSION_ULID}`, base: "c".repeat(40), files: [{ path: "notes.md", status: "modified", added: 1, removed: 0, diff: "+hi\n" }], reason: null };
const result = (seq: number) => ev(seq, "result", { turn: 1, text: "Wrote notes.md.", stop_reason: "end_turn", checks: [] }, { actor: "node" });

test("high-finish-review finishes an idle session so its files can be reviewed", async () => {
  const screen = await open(browser, desktop, { me: me("desktop"), sessions: [summary({ state: "idle", pending_approvals: 0 })], events: wireOf([...opening(), result(6), status(7, "idle")]), reply: {
    "GET /desktop/workspaces/review": { status: 200, body: review },
    [`POST /api/sessions/${SESSION_ULID}/cancel`]: { status: 200, body: {} },
  } }, `/high/s/${SESSION_ULID}`, { width: 1440, height: 900 });
  try {
    await screen.page.getByTestId("high-finish-review").waitFor();
    assert.equal(await screen.page.getByTestId("high-accept").count(), 0);
    await Promise.all([
      screen.page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/api/sessions/${SESSION_ULID}/cancel`)),
      screen.page.getByTestId("high-finish-review").click(),
    ]);
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

const finished = () => ({ me: me("desktop"), sessions: [summary({ state: "done", pending_approvals: 0 })], events: wireOf([...opening(), result(6), status(7, "done")]) });

test("high-accept accepts a finished attempt's files into the project", async () => {
  const screen = await open(browser, desktop, { ...finished(), reply: {
    "GET /desktop/workspaces/review": { status: 200, body: review },
    "POST /desktop/workspaces/accept": { status: 200, body: { ...review, state: "accepted" } },
  } }, `/high/s/${SESSION_ULID}`, { width: 1440, height: 900 });
  try {
    await screen.page.getByTestId("high-accept").click();
    await screen.page.getByText("Accepted into your project", { exact: true }).waitFor();
    assert.deepEqual(screen.seen.filter((r) => r.method === "POST" && r.path === "/desktop/workspaces/accept").map((r) => r.body), [{ session: SESSION_ULID, base: review.base }]);
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("high-drop asks to confirm, then drops a finished attempt", async () => {
  const screen = await open(browser, desktop, { ...finished(), reply: {
    "GET /desktop/workspaces/review": { status: 200, body: review },
    "POST /desktop/workspaces/drop": { status: 200, body: { ...review, state: "dropped" } },
  } }, `/high/s/${SESSION_ULID}`, { width: 1440, height: 900 });
  try {
    await screen.page.getByTestId("high-drop").click();
    assert.equal(screen.seen.filter((r) => r.path === "/desktop/workspaces/drop").length, 0, "Drop alone discards nothing");
    await screen.page.getByTestId("high-drop-confirm").click();
    await screen.page.getByText("Attempt dropped", { exact: true }).waitFor();
    assert.deepEqual(screen.seen.filter((r) => r.method === "POST" && r.path === "/desktop/workspaces/drop").map((r) => r.body), [{ session: SESSION_ULID, base: review.base }]);
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});
