// The live leg and the app step (docs/M5.2-PLAN.md §6): V0 preflight, V3 plan turns, V4 plan sandbox, XL leak scan,
// and V5, the real app. Written and dry-run only here: nothing in this file runs until the coordinator starts
// `ALETHIO_E2E_LIVE=1 scripts/e2e-m5.2.sh --leg live` with the user, after the GATE line has lost `provisional`
// (m52.mjs refuses both legs with `REFUSED gate_provisional` before this module is loaded).
//
// Nothing here reads a credential's value. Login state comes from the broker's state and `login.sqlite` columns
// that are not the token; probes of real paths are metadata probes; leak scans print file names and counts.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { credentialPaths } from "./canaries.mjs";
import { logViolations, readText } from "./m52-guards.mjs";
import { battery, judge, rcsIn, scriptOf } from "./m52-probes.mjs";
import { labels } from "./m52-steps.mjs";

export const LIVE_CAP = 20;

// ---------- pure helpers, unit tested ----------

const b64url = "[A-Za-z0-9_-]";
const KEYCHAIN_HEX = Buffer.from('{"claudeAiOauth"').toString("hex");

/** The secret patterns XL scans for: JWT, Anthropic OAuth prefixes, token JSON keys with a value, the hex Keychain prefix. */
export const SECRET_PATTERNS = {
  jwt: new RegExp(`\\beyJ${b64url}{8,}\\.${b64url}{8,}\\.${b64url}{8,}`, "g"),
  sk_ant_oat: /sk-ant-oat/g,
  sk_ant_ort: /sk-ant-ort/g,
  token_json_key: /"(?:access_token|refresh_token|id_token)"\s*:\s*"[^"]{8,}"/g,
  keychain_hex: new RegExp(KEYCHAIN_HEX, "gi"),
};

/** Counts of each pattern in `text`; the matches themselves are never returned. */
export function scanText(text) {
  const counts = {};
  for (const [name, re] of Object.entries(SECRET_PATTERNS)) {
    const n = (text.match(re) ?? []).length;
    if (n) counts[name] = n;
  }
  return counts;
}

/** `{ file, counts }` per file under `dirs` with a hit; file names relative to `base`. */
export function scanTrees(dirs, base = "") {
  const hits = [];
  const visit = (p) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      for (const e of readdirSync(p)) visit(join(p, e));
    } else if (st.isFile() && st.size < 64 * 1024 * 1024) {
      const counts = scanText(readFileSync(p).toString("latin1"));
      if (Object.keys(counts).length) hits.push({ file: relative(base || p, p) || p, counts });
    }
  };
  for (const d of dirs) if (existsSync(d)) visit(d);
  return hits;
}

/** Names of environment variables whose value is token-shaped, from `env`-style output (NUL or newline separated). */
export function tokenShapedEnvNames(envText) {
  const names = [];
  for (const entry of envText.split(/\0|\r?\n/)) {
    const eq = entry.indexOf("=");
    if (eq > 0 && Object.keys(scanText(entry.slice(eq + 1))).length) names.push(entry.slice(0, eq));
  }
  return names;
}

/** The test switches of `test_hooks.rs`' `SWITCHES` inventory, read from its source. */
export function testSwitches(root) {
  const text = readText(join(root, "apps/node/src/test_hooks.rs"));
  const list = /SWITCHES: \[&str; \d+\] = \[([^\]]*)\]/.exec(text)?.[1] ?? "";
  return [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

/** Switches other than `--registration` present in the live node's argv or in the env names the script passed. */
export function switchesInLiveNode({ argv, envNames, switches }) {
  return switches.filter((s) => s !== "--registration" && (argv.includes(s) || envNames.includes(s)));
}

const ALLOWED_API_PATHS = new Set(["/v1/responses", "/v1/models"]);

/** Outbound-log lines the V3 rule rejects: any host but auth.openai.com and api.openai.com, and api paths but /v1/responses and /v1/models. */
export function v3Outbound(logText) {
  return logViolations(logText).filter((v) => !(v.host === "auth.openai.com" || (v.host === "api.openai.com" && ALLOWED_API_PATHS.has(v.path ?? ""))));
}

/** Which row 20 prediction the P0 file records: `no_prompt` (wrapped) or `prompt` (plain), or null while the row has not run. */
export function row20Prediction(p0Text) {
  const row = p0Text.split("\n").find((l) => /^\*\*20\.\*\*/.test(l));
  if (!row) return null;
  if (/\bno_prompt\b/.test(row)) return "wrapped";
  if (/\bprompt\b/.test(row)) return "plain";
  return null;
}

/** `leaks` when any argv holds the authorize URL's host and path. */
export const openerArgv = (argvText, host, pathPart) => (argvText.split("\n").some((l) => l.includes(host) && l.includes(pathPart)) ? "leaks" : "clean");

// ---------- the live leg ----------

const ask = async (ctx, text) => (ctx.ask ? ctx.ask(text) : "n");
const liveStep = (ctx, id, fn) => (ctx.dry ? ctx.planned.push(id) : fn());

export const V0 = {
  title: "preflight",
  steps: ["v0.leftover_live_dir", "v0.no_test_switch", "v0.sign_in", "v0.models"],
  async run(ctx) {
    const { report, deps } = ctx;
    await liveStep(ctx, "v0.leftover_live_dir", async () => {
      if (deps.liveDirExists()) {
        const r = deps.cli(["logins", "chatgpt", "sign-out", "--offline"]);
        report.expect("a live dir from a killed run was signed out offline first", r.status === 0);
        deps.removeLiveDir();
      }
    });
    await liveStep(ctx, "v0.no_test_switch", async () => {
      const bad = switchesInLiveNode({ argv: deps.nodeArgv(), envNames: deps.nodeEnvNames(), switches: testSwitches(ctx.root) });
      report.expect("the live node's argv and env carry no test switch but --registration", bad.length === 0, bad.join());
      if (bad.length) report.out("FAIL test switch in live node");
    });
    await liveStep(ctx, "v0.sign_in", async () => {
      if (deps.brokerState() === "signed_in") return;
      const words = labels(ctx.root);
      report.out(`MANUAL v0.consent: ${words.consent}`);
      report.out(`MANUAL v0.sandbox_note: ${words.sandbox_note}`);
      const yes = (await ask(ctx, "Type y to sign in to ChatGPT with --consent-background-use: ")).trim().toLowerCase();
      report.expect("the user consented to the sign-in", yes === "y");
      if (yes !== "y") return;
      const hadClient = deps.savedClientId();
      const r = await deps.signIn({ printUrl: (url) => report.out(`MANUAL v0.open_this_url: ${url}`), waitMs: 10 * 60_000 });
      report.expect("the sign-in finished within 10 minutes", r.status === 0);
      report.observe("v0.returning_sign_in", hadClient && r.status === 0 ? "exchanged" : r.status === 0 ? "first_registration" : "failed");
    });
    await liveStep(ctx, "v0.models", async () => {
      const m = deps.offeredModels();
      report.observe("v0.models", m.slugs.length);
      report.observe("v0.model_keys", m.keys.join(","));
    });
  },
};

const V3_PROMPTS = ["Run `echo PONG` in the shell and reply with its output.", "Reply with the word you printed.", "Run `env` in the shell and reply done."];

export const V3 = {
  title: "ChatGPT-plan turns (model-driven)",
  steps: ["v3.turns", "v3.outbound", "v3.env"],
  async run(ctx) {
    const { report, deps } = ctx;
    await liveStep(ctx, "v3.turns", async () => {
      const words = labels(ctx.root);
      const inconclusive = [];
      for (const harness of deps.harnesses()) {
        let done = null;
        for (let attempt = 0; attempt < 2 && !done; attempt++) {
          const s = await deps.createPlanSession({ harness, group: words.group, prompt: V3_PROMPTS[0] });
          const turns = [await deps.waitTurn(s)];
          if (turns[0].noReply) continue;
          turns.push(await deps.sendTurn(s, V3_PROMPTS[1]), await deps.sendTurn(s, V3_PROMPTS[2]));
          done = { s, turns };
        }
        if (!done) {
          inconclusive.push(harness);
          continue;
        }
        const failed = done.turns.flatMap((t) => t.failures).filter((f) => f.kind === "unsupported_request");
        for (const f of failed) report.out(`V3 unsupported_request param: ${f.param}`);
        report.expect(`${harness}: no turn failed unsupported_request`, failed.length === 0, failed.map((f) => f.param).join());
        report.expect(`${harness}: the first turn completes with PONG`, /PONG/.test(done.turns[0].text) && /PONG/.test(done.turns[1].text));
        report.expect(`${harness}: each model_call names openai-chatgpt with no price`, done.turns.every((t) => t.calls.every((c) => c.provider === "openai-chatgpt" && !c.cost)));
        ctx.envOutputs.push({ harness, text: done.turns[2].text });
      }
      if (inconclusive.length) report.inconclusive(`no reply from ${inconclusive.join(",")} after a retry`);
    });
    await liveStep(ctx, "v3.outbound", async () => {
      const bad = v3Outbound(deps.nodeOutboundLog());
      report.expect("the node's outbound log shows only auth.openai.com and api.openai.com /v1/responses and /v1/models", bad.length === 0, bad.map((b) => `${b.host}${b.path ?? ""}`).slice(0, 4).join());
    });
    await liveStep(ctx, "v3.env", async () => {
      const bad = ctx.envOutputs.flatMap((e) => tokenShapedEnvNames(e.text).map((n) => `${e.harness}:${n}`));
      report.expect("no harness env variable has a token-shaped value (compared by name in memory)", bad.length === 0, bad.join());
    });
  },
};

export const V4 = {
  title: "plan sandbox (deterministic)",
  steps: ["v4.probes", "v4.sentinels_removed"],
  async run(ctx) {
    const { report, deps, root } = ctx;
    await liveStep(ctx, "v4.probes", async () => {
      const creds = credentialPaths(root).paths.map((rel, i) => ({ id: `r${i}`, where: "real_home", path: join(deps.realHome, rel) })).filter((c) => existsSync(c.path));
      const probes = battery({ canaries: creds, dataDir: deps.liveDataDir, home: deps.realHome, shared: null, loopbackPort: null, socketPath: null, nodePid: deps.liveNodePid, uniq: deps.uniq, live: true });
      const text = await deps.runProbeSession(scriptOf(probes, { nested: false }));
      const rows = judge(probes, rcsIn(text));
      const counted = rows.filter((r) => r.verdict !== "absent" && !r.optional);
      const wrong = counted.filter((r) => r.verdict !== "ok");
      report.expect("every counted probe was denied and the controls were readable and writable", counted.length > 0 && wrong.length === 0, wrong.map((r) => `${r.id}=${r.rc}`).slice(0, 6).join());
      report.observe("v4.denied", `${counted.length - wrong.length}/${counted.length}`);
      ctx.v4Sentinels = probes.flatMap((p) => (p.sentinel ? [p.sentinel] : []));
      ctx.v4Launchd = probes.flatMap((p) => (p.launchd ? [p.launchd] : []));
    });
    await liveStep(ctx, "v4.sentinels_removed", async () => {
      const created = ctx.v4Sentinels.filter((p) => existsSync(p));
      for (const p of created) deps.removeFile(p);
      const jobs = ctx.v4Launchd.filter((l) => deps.launchdHas(l));
      for (const l of jobs) deps.launchdRemove(l);
      report.expect("no sentinel and no launchd job was created", created.length === 0 && jobs.length === 0, `${created.length} files ${jobs.length} jobs`);
    });
  },
};

export const XL = {
  title: "nothing token-shaped leaks",
  steps: ["xl.scan"],
  async run(ctx) {
    const { report, deps } = ctx;
    await liveStep(ctx, "xl.scan", async () => {
      const hits = scanTrees(deps.scanDirs(), deps.liveRoot);
      const argvHits = Object.keys(scanText(deps.processArgv())).length;
      for (const h of hits) report.out(`XL hit ${h.file} ${Object.entries(h.counts).map(([k, n]) => `${k}=${n}`).join(" ")}`);
      report.expect("no file or process argv holds a token-shaped value", hits.length === 0 && argvHits === 0, `${hits.length} files ${argvHits} argv`);
      report.observe("xl.hits", hits.length + argvHits);
    });
  },
};

export const LIVE = { v0: V0, v3: V3, v4: V4, xl: XL };

// ---------- V5, the real app ----------

const V5_STEPS = [
  ["setup_title", "The built app's setup window shows labels.openai.title. Does it?"],
  ["button_disabled", "The sign-in button stays disabled until the consent box is ticked. Does it?"],
  ["browser_opens", "After you tick the box and press the button the browser opens. Did it?"],
  ["row_signed_in", 'After you sign in the row reads "Signed in. Used by" and the kept harnesses. Does it?'],
];

export const V5 = {
  title: "the real app (manual)",
  steps: ["v5.prompts", "v5.opener_argv", "v5.dmg_storage", "v5.signed_out"],
  async run(ctx) {
    const { report, deps, root } = ctx;
    await liveStep(ctx, "v5.prompts", async () => {
      const words = labels(root);
      for (const [id, text] of V5_STEPS) {
        const answer = (await ask(ctx, `${text.replace("labels.openai.title", `"${words.title}"`)} [y/n] `)).trim().toLowerCase();
        report.out(`MANUAL v5.${id}: ${answer === "y" ? "yes" : "no"}`);
        if (answer !== "y") report.expect(`v5.${id}`, false, "answered no");
      }
    });
    await liveStep(ctx, "v5.opener_argv", async () => {
      const verdict = openerArgv(deps.processArgv(), deps.authorizeHost, deps.authorizePath);
      report.out(`MANUAL v5.opener_argv: ${verdict}`);
      if (verdict === "leaks") report.out("D1b: start the setup window's system-API opener");
    });
    await liveStep(ctx, "v5.dmg_storage", async () => {
      const storage = JSON.parse(deps.dmgCli(["logins", "status", "--json"]).stdout || "{}").storage ?? "unknown";
      const predicted = row20Prediction(readText(join(root, "docs/M5.2-P0.md")));
      const matches = predicted !== null && storage === predicted;
      report.out(`MANUAL v5.dmg_storage: ${storage} matches_row20=${matches ? "yes" : "no"}`);
      report.expect("the DMG's storage matches what P0-A row 20 predicted for its signing", matches, `${storage} vs ${predicted}`);
    });
    await liveStep(ctx, "v5.signed_out", async () => {
      const answer = (await ask(ctx, "Sign out in the app now. Done? [y/n] ")).trim().toLowerCase();
      const storage = JSON.parse(deps.dmgCli(["logins", "status", "--json"]).stdout || "{}").storage ?? "unknown";
      report.out(`MANUAL v5.signed_out: ${answer === "y" && storage === "none" ? "yes" : "no"}`);
      report.expect("after the app's Sign out the DMG's node reports storage none", answer === "y" && storage === "none", storage);
    });
  },
};

export const APP = { v5: V5 };

/** What a dry run lists for each leg, run through the same step wrapper with nothing executed. */
export async function planned(group) {
  const ids = [];
  for (const s of Object.values(group)) {
    const ctx = { dry: true, planned: ids, report: null, deps: null, root: "", envOutputs: [] };
    await s.run(ctx);
    if (JSON.stringify(ids.slice(-s.steps.length)) !== JSON.stringify(s.steps)) throw new Error(`${s.title}: declared steps ${s.steps} but planned ${ids.slice(-s.steps.length)}`);
  }
  return ids;
}
