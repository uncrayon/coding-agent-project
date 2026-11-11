// Scenario W, the setup window (docs/M5.2-PLAN.md §6; macOS, Linux `SKIP w`): the runner's hook for
// `node apps/desktop/ui/test/run.mjs`, which loads the real index.html, setup.js and setup.css in Playwright with a
// mocked IPC that replays each `DesktopStatus.logins` state.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { step } from "./m52-steps.mjs";

/** The states the spec replays, read from its source so the count is the spec's and not a copy. */
export function specViews(root) {
  const file = join(root, "apps/desktop/ui/test/setup.spec.mjs");
  const m = existsSync(file) ? /export const VIEWS = \[([^\]]*)\]/.exec(readFileSync(file, "utf8")) : null;
  return m ? [...m[1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]) : [];
}

/** The runner's `OK setup-ui ...` line parsed: the flags and the states it replayed. */
export function parseSetupOk(output) {
  const line = output.split("\n").find((l) => l.startsWith("OK setup-ui"));
  if (!line) return null;
  const flags = Object.fromEntries([...line.matchAll(/\b([a-z_]+)=(\S+)/g)].map((m) => [m[1], m[2]]));
  return { flags, states: (flags.states ?? "").split(",").filter(Boolean) };
}

export const W = {
  title: "the setup window",
  async run(ctx) {
    const { report, root } = ctx;
    await step(ctx, "w.setup_ui", { macOnly: true }, async () => {
      const run = spawnSync(process.execPath, [join(root, "apps/desktop/ui/test/run.mjs")], { cwd: root, encoding: "utf8", timeout: 240_000 });
      const ok = parseSetupOk(run.stdout ?? "");
      report.expect("the setup window's Playwright run passes", run.status === 0 && ok !== null, `${run.status} ${(run.stdout ?? "").trim().split("\n").slice(-2).join(" | ")}`);
      if (!ok) return;
      report.expect("the sign-in button is disabled until the consent box is ticked", ok.flags.button_disabled_until_consent === "yes");
      report.expect("the sandbox note lists the workflows row 17 found broken", ok.flags.sandbox_note === "yes");
      report.observe("w.consent_gate", ok.flags.button_disabled_until_consent);
      const views = specViews(root);
      const shown = views.filter((v) => ok.states.includes(v)).length;
      report.expect("each state shows its labels words", views.length > 0 && shown === views.length, `${shown}/${views.length}`);
      report.observe("w.states", `${shown}/${views.length}`);
    });
  },
};
