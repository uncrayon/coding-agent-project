import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { join } from "node:path";
import { build } from "esbuild";
import type { Browser } from "playwright";
import { opening } from "../../../packages/protocol/ts/test/events.ts";
import { projectContext, type ProjectContext } from "../src/projects.ts";
import { me, SESSION, SESSION_ULID, summary } from "./fixtures.ts";
import { bundle, launch, open, wireOf, type Bundle } from "./pwa.ts";

const context: ProjectContext = {
  project: { id: "selected", name: "project-selected", label: "name-that-llm", source: "/projects/name-that-llm", base: "a".repeat(40), status: "## main...origin/main\n M README.md", source_branch: "main" },
  working_copy: "/alethio/worktrees/task",
  working_branch: `alethio/${SESSION_ULID}`,
};
let browser: Browser;
let built: Bundle;
before(async () => {
  [browser, built] = await Promise.all([launch(), bundle()]);
  const result = await build({ stdin: {
    contents: `import {render} from 'preact';
      import {SessionDetails} from './views/Session.tsx';
      import {initialStream,ingest} from './store.ts';
      const context=${JSON.stringify(context)};
      if(location.search) { delete context.project.source_branch; context.working_branch=null; }
      const state=ingest(initialStream(${JSON.stringify(SESSION)}),${JSON.stringify(JSON.stringify({ t: "events", events: wireOf(opening()) }))});
      render(<SessionDetails ulid=${JSON.stringify(SESSION_ULID)} view={state.view} summary={${JSON.stringify(summary())}} sessions={[]} names={new Map()} nav={()=>{}} project={{kind:'available',context}}/>,document.getElementById('app'));`,
    resolveDir: join(import.meta.dirname, "../src"), sourcefile: "project-context-host.tsx", loader: "tsx",
  }, bundle: true, write: false, format: "esm", target: "es2022", jsx: "automatic", jsxImportSource: "preact", logLevel: "warning" });
  built = { ...built, js: result.outputFiles[0]?.text ?? "" };
});
after(() => browser?.close());

test("a read-only task shows original main and separate working-copy branch before any checkpoint", async () => {
  const screen = await open(browser, built, { me: me("desktop") }, "/", { width: 1440, height: 900 });
  try {
    await screen.page.getByTestId("project-branch").waitFor();
    assert.equal(await screen.page.getByTestId("project-branch").textContent(), "Project branch main · at task start");
    assert.equal(await screen.page.getByTestId("working-copy-branch").textContent(), `Alethio working copy branch alethio/${SESSION_ULID}`);
    assert.match((await screen.page.getByTestId("session-workspace").textContent()) ?? "", /Creating it did not move or commit your original work/);
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("missing source branch is not replaced with the task branch or main", async () => {
  const screen = await open(browser, built, { me: me("desktop") }, "/?unknown", { width: 1440, height: 900 });
  try {
    await screen.page.getByTestId("project-branch").waitFor();
    assert.equal(await screen.page.getByTestId("project-branch").textContent(), "Project branch Not recorded · at task start");
    assert.equal(await screen.page.getByTestId("working-copy-branch").textContent(), "Alethio working copy branch Unavailable");
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("native project context preserves both branch identities and rejects malformed branch data", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => Response.json(context));
  try {
    assert.deepEqual(await projectContext(SESSION_ULID), context);
    fetch.mock.mockImplementation(async () => Response.json({ ...context, working_branch: 42 }));
    await assert.rejects(projectContext(SESSION_ULID), /working copy branch could not be read/);
    fetch.mock.mockImplementation(async () => Response.json({ ...context, project: { ...context.project, source_branch: 42 } }));
    await assert.rejects(projectContext(SESSION_ULID), /project could not be read/);
  } finally { fetch.mock.restore(); }
});
