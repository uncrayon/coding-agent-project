// Runs `--leg live` and `--leg app <dmg>` (docs/M5.2-PLAN.md §6, §5 "Probe, live and registration dirs"). Both legs are
// refused before any process starts while the GATE line is provisional (`REFUSED gate_provisional`), and the live
// leg also needs `ALETHIO_E2E_LIVE=1`. Neither runs in E2: the coordinator starts them with the user.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { LIVE_CAP, APP, LIVE } from "./m52-live.mjs";
import { gateRefusal } from "./m52-gap.mjs";
import { LiveCapWatchdog, countPlanCalls, signOutRunner } from "./m52-guards.mjs";
import { Report, verdictOf } from "./m52-core.mjs";
import { eventsOf, loginFailures, modelCalls, summaryOf } from "./m52-observe.mjs";
import { ControlPlane } from "./lib.mjs";
import { api, claimDevice, nodeCapabilities } from "./m52-stack.mjs";
import { identity, sleep, until } from "./m52-steps.mjs";
import { randomBytes } from "node:crypto";

const SUPPORT = join(homedir(), "Library/Application Support");
export const LIVE_DIR = join(SUPPORT, "dev.alethio.m52-live");
export const REGISTRATION = join(SUPPORT, "dev.alethio.m52-registration/registration.json");

/** `REFUSED <why>` for a leg that may not start, or null. */
export function refusalFor(leg, { accepted, env, platform }) {
  const gate = gateRefusal(accepted);
  if (gate) return gate;
  if (platform !== "darwin") return "mac_only";
  if (leg === "live" && env.ALETHIO_E2E_LIVE !== "1") return "live_not_enabled";
  return null;
}

const psRows = () => spawnSync("ps", ["-A", "-ww", "-o", "pid=,command="], { encoding: "utf8" }).stdout;

function liveDeps(ctx) {
  const { nodeBin, dataDir, cookie, stack, env } = ctx;
  const apiCtx = { stack, cookie };
  const run = (args) => spawnSync(nodeBin, [...args, "--data", dataDir], { env, encoding: "utf8", timeout: 120_000 });
  const status = () => JSON.parse(run(["logins", "status", "--json"]).stdout || "{}");
  const offers = () => nodeCapabilities(stack.dirs.cp)?.harnesses?.map((h) => ({ id: h.id, openai: h.logins?.find((l) => l.provider === "openai") })) ?? [];
  const turnResult = async (session, before) => {
    const s = await until(`${session} to finish its turn`, 240_000, async () => {
      const sum = await summaryOf(apiCtx, session);
      return sum && ["idle", "done", "failed", "cancelled"].includes(sum.state) ? sum : null;
    }, 2000).catch(() => null);
    const events = (await eventsOf(apiCtx, session)).filter((e) => e.seq > before);
    return { summary: s, text: JSON.stringify(events), failures: loginFailures(events), calls: modelCalls(events), noReply: !s || !/"result"/.test(JSON.stringify(events)) };
  };
  return {
    realHome: homedir(),
    liveDataDir: dataDir,
    liveRoot: ctx.liveDir,
    uniq: randomBytes(4).toString("hex"),
    get liveNodePid() { return ctx.node?.pid; },
    liveDirExists: () => existsSync(ctx.liveDir),
    removeLiveDir: () => rmSync(ctx.liveDir, { recursive: true, force: true }),
    cli: (args) => run(args),
    nodeArgv: () => psRows().split("\n").filter((l) => ctx.node?.pid && l.trim().startsWith(`${ctx.node.pid} `)).join("\n"),
    nodeEnvNames: () => Object.keys(env),
    brokerState: () => String(status().logins?.find((l) => l.provider === "openai")?.state ?? "none"),
    savedClientId: () => existsSync(join(dataDir, "login.sqlite")),
    signIn: ({ printUrl, waitMs }) => new Promise((ok) => {
      const p = spawn(nodeBin, ["logins", "chatgpt", "sign-in", "--consent-background-use", "--data", dataDir], { env, stdio: ["ignore", "pipe", "pipe"] });
      let buf = "";
      p.stdout.on("data", (d) => {
        buf += d;
        for (const line of buf.split("\n")) {
          try {
            const j = JSON.parse(line);
            if (j.step === "open_browser" && !p.printed) {
              p.printed = true;
              printUrl(j.url);
            }
          } catch {}
        }
      });
      const timer = setTimeout(() => p.kill("SIGTERM"), waitMs);
      p.on("exit", (status) => {
        clearTimeout(timer);
        ok({ status });
      });
    }),
    offeredModels: () => {
      const o = offers().find((h) => h.openai)?.openai;
      return { slugs: o?.models ?? [], keys: Object.keys(o ?? {}).sort() };
    },
    harnesses: () => JSON.parse(readFileSync(join(ctx.root, "packages/protocol/data/login-policy.json"), "utf8")).providers.openai.harnesses,
    createPlanSession: async ({ harness, prompt }) => {
      const node = identity({ stack: { dirs: { data: dataDir } } }, "node");
      const model = offers().find((h) => h.id === harness)?.openai?.models?.[0];
      const r = await api(stack, cookie, "/api/sessions", {
        client_request_id: `live-${randomBytes(6).toString("hex")}`, prompt, node, harness, model, effort: null, repo: { provider: "node_local", node, name: "scratch" },
        approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null, conversation: true, source: { kind: "login", provider: "openai" },
      });
      return { session: r.body?.session, created: r };
    },
    waitTurn: (s) => turnResult(s.session, 0),
    sendTurn: async (s, text) => {
      const before = (await eventsOf(apiCtx, s.session)).at(-1)?.seq ?? 0;
      await api(stack, cookie, `/api/sessions/${s.session.slice(s.session.indexOf(":") + 1)}/messages`, { client_request_id: `live-${randomBytes(6).toString("hex")}`, text });
      return turnResult(s.session, before);
    },
    nodeOutboundLog: () => (existsSync(join(ctx.liveDir, "logs/node.log")) ? readFileSync(join(ctx.liveDir, "logs/node.log"), "utf8") : ""),
    scanDirs: () => [join(ctx.liveDir, "logs"), stack.dirs.cp, join(dataDir, "..", "work")],
    processArgv: () => psRows(),
    removeFile: (p) => rmSync(p, { force: true }),
    launchdHas: (label) => spawnSync("launchctl", ["list", label], { encoding: "utf8" }).status === 0,
    launchdRemove: (label) => spawnSync("launchctl", ["remove", label]),
    runProbeSession: async () => {
      throw new Error("V4 needs a test-fake-upstream node on the live data dir; U4L wires that run with the coordinator");
    },
  };
}

function appDeps(ctx, dmg) {
  return {
    processArgv: () => psRows(),
    authorizeHost: "auth.openai.com",
    authorizePath: "authorize",
    dmgCli: (args) => spawnSync(ctx.dmgNode, [...args, "--data", ctx.dmgData], { encoding: "utf8", timeout: 60_000 }),
    dmg,
  };
}

async function prompter() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return { ask: (q) => rl.question(q), close: () => rl.close() };
}

/** `--leg live`: V0, V3, V4, XL under the LIVE_CAP watchdog, then the trap's sign-out and removal of the live dir. */
export async function runLive({ root, opt, nodeBin, accepted }) {
  const report = new Report();
  const refused = refusalFor("live", { accepted, env: process.env, platform: process.platform });
  if (refused) {
    report.out(`REFUSED ${refused}`);
    report.out(`VERDICT: INCONCLUSIVE ${refused}`);
    return 2;
  }
  const liveDir = LIVE_DIR;
  const dataDir = join(liveDir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const home = homedir();
  const env = { PATH: process.env.PATH, LANG: process.env.LANG ?? "C.UTF-8", HOME: home };
  const port = Number(opt.port);
  const cpDir = join(liveDir, "cp");
  const enroll = `env -i PATH=${JSON.stringify(process.env.PATH)} HOME=${JSON.stringify(home)} ${nodeBin} enroll --cp http://127.0.0.1:${port} --data ${JSON.stringify(dataDir)} --work-root ${JSON.stringify(join(liveDir, "work"))} --code-stdin --name live --node-bin ${JSON.stringify(process.execPath)}`;
  const cp = new ControlPlane({ data: cpDir, port, listen: `127.0.0.1:${port + 3}`, enrollCmd: enroll, log: false });
  const stack = { cp, dirs: { cp: cpDir, data: dataDir } };
  const ctx = { report, root, nodeBin, dataDir, liveDir, env, stack, envOutputs: [], node: null };
  const prompt = await prompter();
  ctx.ask = prompt.ask;
  let watchdog = null;
  try {
    await cp.start();
    ctx.cookie = await claimDevice(stack);
    const args = ["serve", "--data", dataDir, "--local-port", String(port + 4), ...(existsSync(REGISTRATION) ? ["--registration", REGISTRATION] : [])];
    ctx.node = spawn(nodeBin, args, { env, stdio: "ignore" });
    await sleep(3000);
    ctx.deps = liveDeps(ctx);
    watchdog = new LiveCapWatchdog({ cap: LIVE_CAP, count: () => countPlanCalls(cpDir), signOut: signOutRunner({ bin: nodeBin, data: dataDir, env }) }).start();
    const only = opt.only ? new Set(opt.only.split(",")) : null;
    for (const [k, s] of Object.entries(LIVE)) {
      if (only && !only.has(k)) continue;
      report.out(`SCENARIO ${k}`);
      try {
        await s.run(ctx);
      } catch (e) {
        report.expect(`${k} ran to its end`, false, String(e?.message ?? e).slice(0, 200));
      }
    }
  } finally {
    await watchdog?.stop();
    const out = spawnSync(nodeBin, ["logins", "chatgpt", "sign-out", "--data", dataDir], { env, encoding: "utf8", timeout: 60_000 });
    report.expect("the trap's sign-out succeeded", out.status === 0, out.stderr.slice(0, 120));
    ctx.node?.kill("SIGTERM");
    await cp.stopClean?.().catch(() => {});
    prompt.close();
    if (!opt["keep-login"] && out.status === 0) rmSync(liveDir, { recursive: true, force: true });
  }
  const spent = watchdog?.verdict();
  const v = verdictOf(report, { extra: spent ? [`FAIL ${spent}`] : [] });
  report.out(`VERDICT: ${v.word} ${v.reason}`);
  return v.word === "PASS" ? 0 : v.word === "FAIL" ? 1 : 2;
}

/** `--leg app <dmg>`: V5's manual steps on the built app, signing the DMG's node out on every exit path. */
export async function runApp({ root, opt, dmg, accepted }) {
  const report = new Report();
  const refused = refusalFor("app", { accepted, env: process.env, platform: process.platform });
  if (refused) {
    report.out(`REFUSED ${refused}`);
    report.out(`VERDICT: INCONCLUSIVE ${refused}`);
    return 2;
  }
  if (!dmg || !existsSync(dmg)) {
    report.out("VERDICT: FAIL --leg app needs the DMG path");
    return 1;
  }
  const mount = join(LIVE_DIR, "dmg-mount");
  mkdirSync(mount, { recursive: true, mode: 0o700 });
  const attach = spawnSync("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, dmg], { encoding: "utf8" });
  if (attach.status !== 0) {
    report.out(`VERDICT: FAIL could not mount the DMG: ${attach.stderr.slice(0, 120)}`);
    return 1;
  }
  const prompt = await prompter();
  const ctx = { report, root, ask: prompt.ask, dmgNode: join(mount, readdirApp(mount), "Contents/MacOS/alethio-node"), dmgData: join(homedir(), "Library/Application Support/dev.alethio.desktop/node"), envOutputs: [] };
  ctx.deps = appDeps(ctx, dmg);
  const signOutDmg = () => spawnSync(ctx.dmgNode, ["logins", "chatgpt", "sign-out", "--offline", "--data", ctx.dmgData], { encoding: "utf8", timeout: 60_000 });
  const onSignal = () => {
    signOutDmg();
    process.exit(2);
  };
  process.on("SIGINT", onSignal);
  try {
    for (const s of Object.values(APP)) await s.run(ctx);
  } finally {
    if (report.failures.length) signOutDmg();
    process.off("SIGINT", onSignal);
    prompt.close();
    spawnSync("hdiutil", ["detach", mount]);
  }
  const v = verdictOf(report, {});
  report.out(`VERDICT: ${v.word} ${v.reason}`);
  return v.word === "PASS" ? 0 : v.word === "FAIL" ? 1 : 2;
}

function readdirApp(mount) {
  const r = spawnSync("ls", [mount], { encoding: "utf8" }).stdout.split("\n").find((n) => n.endsWith(".app"));
  return r ?? "Alethio.app";
}
