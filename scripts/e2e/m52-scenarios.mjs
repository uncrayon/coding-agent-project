// The hermetic scenarios L, P, R, A and X (docs/M5.2-PLAN.md §6). Each is `{ title, run(ctx) }`; E2 adds B, H,
// Q, S, O and W. A step whose unit is not in the tree prints `PENDING <step> <unit>` and keeps the run from
// passing; on Linux a sandbox step prints `SKIP <step> linux_no_sandbox`.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { searchTrees } from "./canaries.mjs";
import { PLAN_FULL, PLAN_RUN, descendants, eventsOf, loginFailures, walk } from "./m52-observe.mjs";
import { api, nodeCapabilities, restartCp, restartNode, startSecondNode } from "./m52-stack.mjs";
import { randomBytes } from "node:crypto";
import { B, brokerState, freshSignIn, resetLoginStore } from "./m52-broker.mjs";
import { O } from "./m52-revoke.mjs";
import { H, Q } from "./m52-plan.mjs";
import { S } from "./m52-sandbox.mjs";
import { W } from "./m52-window.mjs";
import { adminRoutes, asSession, cli, cliAsync, eventsText, identity, labels, nodeHttp, offers, openaiHarnesses, planBody, scriptedSession, secretNames, signInThroughFake, step, until, untilOffers, untilSessionEnds } from "./m52-steps.mjs";

const text = (root, rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : "");
const stubbed = (root, rel) => text(root, rel) === "" || text(root, rel).includes("U0-S stub");

/** Which units' code is in the tree, read from the sources: a U0-S stub still says so in its header. */
export function detectUnits(root) {
  return {
    "U0-A": existsSync(join(root, "apps/node/data/chatgpt-plan.json")),
    L1a: !stubbed(root, "apps/node/src/logins/mod.rs") && text(root, "apps/node/src/local_http.rs").includes("/admin/logins"),
    L1b: /plant/i.test(text(root, "apps/node/src/redact.rs")),
    B1b: !stubbed(root, "apps/node/src/logins/chatgpt.rs"),
    B2b: !text(root, "apps/node/src/gateway/plan.rs").includes("unimplemented!"),
    S1a: !stubbed(root, "apps/node/src/process/sandbox.rs"),
    W1: /login_unavailable/.test(text(root, "apps/control-plane/src/index.ts") + text(root, "apps/control-plane/src/user-do.ts")),
    W2: existsSync(join(root, "apps/web/src/logins.ts")),
    S2c: /danger-full-access/.test(text(root, "apps/node/src/launch.rs") + text(root, "apps/node/src/supervisor.rs")),
    S2d: /supports_websockets/.test(text(root, "apps/node/src/launch.rs") + text(root, "apps/node/src/supervisor.rs") + text(root, "apps/node/src/launch/plan.rs")),
    S2e: /COMMON_DIR/.test(text(root, "apps/node/src/workspace/mod.rs") + text(root, "apps/node/src/workspace/repo.rs")),
    harness_trees: existsSync(join(root, "apps/node/harness/codex/node_modules")),
  };
}

const PLAN_MODELS = ["gpt-5.5", "gpt-5.5-mini"];

// ---------- L, logins advertised ----------

const L = {
  title: "logins advertised",
  async run(ctx) {
    const { report, stack, root } = ctx;
    const k = openaiHarnesses(root);
    report.observe("l.harnesses_in_policy", k.join(","));

    await step(ctx, "l.offers_before_sign_in", { needs: [...PLAN_FULL, "L1b"] }, async () => {
      const want = ctx.platform === "mac" ? "signed_out" : "no_sandbox";
      const o = await untilOffers(ctx, k, want);
      report.expect(`each of the ${k.length} openai harnesses offers openai ${want}`, k.every((h) => o[h].state === want && o[h].models.length === 0));
      report.observe("l.openai_offers", k.length);
      if (ctx.platform !== "mac") {
        const r = cli(ctx, ["logins", "chatgpt", "sign-in", "--consent-background-use"]);
        report.expect("a sign-in on Linux is refused no_sandbox", r.status !== 0 && /no_sandbox/.test(r.stdout + r.stderr));
        report.observe("l.linux", "no_sandbox");
      }
    });

    const seen = new Set();
    const saw = (o) => k.forEach((h) => o[h]?.state && seen.add(o[h].state));
    await step(ctx, "l.sign_in", { needs: [...PLAN_FULL, "L1b"], macOnly: true }, async () => {
      saw(offers(ctx, k));
      const watcher = setInterval(() => {
        const st = offers(ctx, k)[k[0]]?.state;
        if (st) seen.add(st);
      }, 100);
      try {
        const r = await signInThroughFake(ctx);
        report.expect("the sign-in command exits 0", r.result === 0);
        const o = await untilOffers(ctx, k, "signed_in");
        saw(o);
        report.expect("after sign-in each harness reads signed_in with the same real slugs and no hidden model", k.every((h) => o[h].models.join() === PLAN_MODELS.join()), JSON.stringify(o));
      } finally {
        clearInterval(watcher);
      }
      report.facts.storage = JSON.parse(cli(ctx, ["logins", "status", "--json"]).stdout || "{}").storage ?? null;
    });

    await step(ctx, "l.recheck", { needs: [...PLAN_FULL, "L1b"], macOnly: true }, async () => {
      stack.openai.failModels(true);
      await cliAsync(ctx, ["logins", "check"]);
      saw(await untilOffers(ctx, k, "unavailable"));
      stack.openai.failModels(false);
      saw(await untilOffers(ctx, k, "signed_in", 30_000));
      report.observe("l.recheck", "recovered");
      report.observe("l.states_seen", ["signed_out", "signed_in", "unavailable"].filter((st) => seen.has(st)).join(","));
    });

    await step(ctx, "l.mid_attempt_launch", { needs: [...PLAN_FULL, "L1b", "S1a", "harness_trees"], macOnly: true }, async () => {
      await cliAsync(ctx, ["logins", "chatgpt", "sign-out"]);
      const attempt = await signInThroughFake(ctx, { hold: true });
      const s = await scriptedSession(ctx, { harness: "pi", script: "sleep 20" });
      await until("the gateway session's harness runs", 60_000, () => spawnSync("ps", ["-A", "-ww", "-o", "command="], { encoding: "utf8" }).stdout.includes("sandbox-exec"));
      report.observe("l.mid_attempt_launch", "sandboxed");
      await attempt.approve();
      await untilOffers(ctx, k, "signed_in");
      report.expect("the attempt completed signed_in", true);
      await untilSessionEnds(ctx, s.session);
    });

    await step(ctx, "l.unsandboxed_refused", { needs: [...PLAN_FULL, "S1a", "harness_trees"], macOnly: true }, async () => {
      await cliAsync(ctx, ["logins", "chatgpt", "sign-out"]);
      const s = await scriptedSession(ctx, { harness: "pi", script: "sleep 30" });
      const r = await signInThroughFake(ctx);
      report.expect("a sign-in with an unsandboxed gateway session live is refused", r.result !== 0 && /unsandboxed_sessions_live/.test(await readNodeLog(ctx)));
      report.observe("l.unsandboxed_refused", 1);
      await untilSessionEnds(ctx, s.session);
    });

    await step(ctx, "l.logins_off", { needs: [...PLAN_FULL, "L1b", "W1"] }, async () => {
      const mac = ctx.platform === "mac";
      const seen = [];
      let live = null;
      if (mac) {
        await signedIn(ctx);
        live = await scriptedSession(ctx, { harness: "pi", plan: true, script: "sleep 60" });
        await until("the plan session runs its tool", 60_000, () => descendants(ctx).some((r) => /sleep 60/.test(r.command)));
      }
      await restartCp(stack, { LOGINS_OFF: "openai" });
      try {
        if (mac) {
          const ended = await untilSessionEnds(ctx, live.session, 90_000);
          report.expect("LoginsOff stops the live plan session with login: off", ended.state === "failed" && loginFailures(await eventsOf(ctx, live.session)).some((l) => l.kind === "off"), `${ended.state} ${JSON.stringify(loginFailures(await eventsOf(ctx, live.session)))}`);
          seen.push("stopped");
        }
        await until("the next hello drops the openai offers", 90_000, () => {
          const o = offers(ctx, k);
          return k.every((h) => (mac ? o[h] === null : o[h]?.state === "no_sandbox")) && o;
        });
        seen.push(mac ? "absent" : "no_sandbox_kept");
        if (mac) {
          const r = await api(stack, ctx.cookie, "/api/sessions", { client_request_id: `e2e-${randomBytes(6).toString("hex")}`, prompt: "hi", node: identity(ctx, "node"), harness: "pi", model: "gpt-5.5", effort: null, repo: { provider: "node_local", node: identity(ctx, "node"), name: "scratch" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null, source: { kind: "login", provider: "openai" } });
          report.expect("a plan create answers 409 login_unavailable forbidden_by_policy", r.status === 409 && /forbidden_by_policy/.test(JSON.stringify(r.body)), `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
          const signIn = await cliAsync(ctx, ["logins", "chatgpt", "sign-in", "--consent-background-use"]);
          const view = JSON.parse(cli(ctx, ["logins", "status", "--json"]).stdout || "{}").logins?.find((l) => l.provider === "openai");
          report.expect("a sign-in is refused forbidden_by_policy, and the grant stays with Sign out offered", signIn.status !== 0 && /forbidden_by_policy/.test(signIn.out) && view?.sign_out_offered === true && brokerState(ctx) !== "signed_out", `${signIn.status} ${signIn.out.slice(-120)} ${JSON.stringify(view).slice(0, 160)}`);
          seen.push("refused");
        }
      } finally {
        await restartCp(stack, {});
      }
      await until("an empty list restores the offers", 90_000, () => {
        const o = offers(ctx, k);
        return k.every((h) => o[h]?.state === (mac ? "signed_in" : "no_sandbox")) && o;
      });
      seen.push("restored");
      report.observe("l.logins_off", seen.join(","));
    });
  },
};

/** A `remote` repo named `name` on `RepoDO`, pushed through the node, so a create that names it can land on any node. */
async function seedRemoteRepo(ctx, name) {
  const { stack, cookie } = ctx;
  const seed = join(ctx.run, `seed-${name}`);
  mkdirSync(seed, { recursive: true });
  writeFileSync(join(seed, "README.md"), `# ${name}\n`);
  const genv = { PATH: process.env.PATH, HOME: stack.dirs.home, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.invalid", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.invalid" };
  for (const a of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "seed"]]) execFileSync("git", ["-C", seed, ...a], { env: genv });
  const put = await fetch(`${stack.cp.url}/api/repos/${name}`, { method: "PUT", headers: { cookie, "content-type": "application/json", origin: stack.cp.url }, body: JSON.stringify({ trunk: "main" }) });
  if (put.status !== 200) throw new Error(`PUT /api/repos/${name} answered ${put.status}`);
  const pushed = cli(ctx, ["repo", "push", name, "--dir", seed, "--trunk", "main"]);
  if (pushed.status !== 0) throw new Error(`repo push exited ${pushed.status}: ${pushed.stderr.trim().slice(-160)}`);
  return { provider: "remote", repo: name, base: "refs/heads/main" };
}

/** L ends signed out, and a plan step after it needs the grant. */
const signedIn = async (ctx) => {
  if (brokerState(ctx) !== "signed_in") {
    const r = await freshSignIn(ctx);
    if (r.result !== 0) throw new Error("the sign-in before the step failed");
  }
  await untilOffers(ctx, openaiHarnesses(ctx.root), "signed_in");
};

const readNodeLog = async (ctx) => (existsSync(join(ctx.stack.dirs.logs, "node.log")) ? readFileSync(join(ctx.stack.dirs.logs, "node.log"), "utf8") : "");

// ---------- P, picker, placement and refusals ----------

const P = {
  title: "picker, placement and refusals",
  async run(ctx) {
    const { report, stack, cookie } = ctx;
    const node = identity(ctx, "node");
    const repo = { provider: "node_local", node, name: "scratch" };
    const create = (extra) => api(stack, cookie, "/api/sessions", { client_request_id: `e2e-${Math.random().toString(16).slice(2)}`, prompt: "hi", node, effort: null, repo, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null, ...extra });

    await step(ctx, "p.forbidden_pair", { needs: ["W1"] }, async () => {
      const r = await create({ harness: "claude-code", model: "gpt-5.5", source: { kind: "login", provider: "openai" } });
      report.expect("claude-code with openai answers 409 login_unavailable forbidden_by_policy", r.status === 409 && /login_unavailable/.test(JSON.stringify(r.body)) && /forbidden_by_policy/.test(JSON.stringify(r.body)), `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
      const bad = await create({ harness: "codex", model: "gpt-5.5", source: { kind: "login", provider: "anthropic" } });
      report.expect("a provider outside the closed set is a 400 at parse", bad.status === 400, `${bad.status}`);
      report.observe("p.forbidden_refused", 1);
    });

    await step(ctx, "p.cross_route", { needs: ["W1", "B2b", "S2d", "harness_trees", "S1a"], macOnly: true }, async () => {
      await signedIn(ctx);
      const planS = await scriptedSession(ctx, { harness: "pi", plan: true, script: "sleep 30" });
      const keyedS = await scriptedSession(ctx, { harness: "pi", script: "sleep 30" });
      await until("both sessions run their tool", 60_000, () => descendants(ctx).filter((r) => /^sleep 30/.test(r.command)).length >= 2);
      const a = await asSession(ctx, planS.session, "/openai/v1/responses", { body: planBody("deepseek-flash") });
      const b = await asSession(ctx, keyedS.session, "/openai/v1/responses", { body: planBody("gpt-5.5") });
      report.expect("a plan token calling a keyed model and a gateway token calling a plan model both get 403 model_out_of_scope", a.status === 403 && /model_out_of_scope/.test(a.body) && b.status === 403 && /model_out_of_scope/.test(b.body), `${a.status} ${a.body.slice(0, 60)} | ${b.status} ${b.body.slice(0, 60)}`);
      await untilSessionEnds(ctx, planS.session);
      await untilSessionEnds(ctx, keyedS.session);
      report.observe("p.cross_route_refused", 2);
    });

    await step(ctx, "p.start_refusal", { needs: [...PLAN_FULL, "W1", "B2b", "S2d", "harness_trees", "S1a"], macOnly: true }, async () => {
      await signedIn(ctx);
      const live = [];
      for (let i = 0; i < 4; i++) live.push(await scriptedSession(ctx, { harness: "pi", plan: true, script: "sleep 60" }));
      const fifth = await scriptedSession(ctx, { harness: "pi", plan: true, script: "true" });
      report.expect("the fifth create is accepted (2xx)", fifth.created.status >= 200 && fifth.created.status < 300, `${fifth.created.status}`);
      const ended = await untilSessionEnds(ctx, fifth.session);
      const detail = walk(await eventsOf(ctx, fifth.session), (o) => typeof o.detail === "string").map((o) => o.detail);
      report.expect("the fifth session ends failed with login_unavailable busy", ended.state === "failed" && detail.includes("login_unavailable busy"), `${ended.state} ${detail.join(",")}`);
      report.observe("p.start_refusal", "failed_busy");
    });

    await step(ctx, "p.picker", { needs: ["W2", ...PLAN_FULL] }, async () => {
      const { chromium } = await import("playwright");
      const browser = await chromium.launch();
      try {
        const words = labels(ctx.root);
        for (const [w, h] of [[390, 844], [1280, 820]]) {
          const page = await browser.newPage({ viewport: { width: w, height: h } });
          await page.context().addCookies([{ name: "alethio_device", value: cookie.split("=")[1], url: stack.cp.url }]);
          await page.goto(stack.cp.url);
          await page.getByTestId("new-task").click();
          const trigger = page.locator("[data-testid=pick-model] .picker-trigger");
          await trigger.waitFor();
          if (await trigger.evaluate((t) => getComputedStyle(t).pointerEvents !== "none" && t.getAttribute("aria-expanded") === "false")) await trigger.click();
          report.expect(`the picker at ${w}x${h} names the ChatGPT plan group`, await page.getByText(words.group).first().isVisible());
          await page.close();
        }
      } finally {
        await browser.close();
      }
    });

    await step(ctx, "p.placed_on_signed_in", { needs: ["W1", "W2", "L1b", ...PLAN_FULL], macOnly: true }, async () => {
      const second = await startSecondNode(stack, cookie);
      try {
        const k = openaiHarnesses(ctx.root);
        const otherOffers = () => nodeCapabilities(stack.dirs.cp, second.node)?.harnesses?.filter((h) => k.includes(h.id)).map((h) => h.logins?.find((l) => l.provider === "openai")?.state) ?? [];
        await until("the second node offers the openai harnesses signed_out", 60_000, () => otherOffers().length === k.length && otherOffers().every((s) => s === "signed_out"));
        await cliAsync(ctx, ["logins", "chatgpt", "sign-out"]);
        await untilOffers(ctx, k, "signed_out");
        const { chromium } = await import("playwright");
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
          await page.context().addCookies([{ name: "alethio_device", value: cookie.split("=")[1], url: stack.cp.url }]);
          await page.goto(stack.cp.url);
          await page.getByTestId("new-task").click();
          await page.getByTestId("new-task-node").getByText("Any capable machine").click();
          const reason = page.locator('[data-testid="model-group-reason"]', { hasText: "Sign in on one of your computers" });
          await reason.first().waitFor({ timeout: 20_000 }).catch(() => {});
          report.expect("with two machines and none signed in, the plan group says to sign in on one of them", await reason.first().isVisible());
        } finally {
          await browser.close();
        }
        await signedIn(ctx);
        const repo = await seedRemoteRepo(ctx, "placed");
        const create = await api(stack, cookie, "/api/sessions", { client_request_id: `e2e-${randomBytes(6).toString("hex")}`, prompt: "[[fake:tool=1]][[fake:cmd=true]]", node: null, harness: "pi", model: "gpt-5.5", effort: null, repo, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null, source: { kind: "login", provider: "openai" } });
        report.expect("a plan create with no node named is placed", !!create.body?.session, `${create.status} ${JSON.stringify(create.body).slice(0, 160)}`);
        const placed = (await api(stack, cookie, "/api/sessions")).body.find((x) => x.session === create.body?.session);
        report.expect("placement picks the signed-in node", placed?.node === node, `${placed?.node} (signed in: ${node}, other: ${second.node})`);
        if (create.body?.session) await untilSessionEnds(ctx, create.body.session);
        report.observe("p.placed_on_signed_in", placed?.node === node ? "yes" : "no");
      } finally {
        await second.stop();
      }
    });
  },
};

// ---------- R, loopback routes refuse agents ----------

const R = {
  title: "loopback routes refuse agents",
  async run(ctx) {
    const { report, stack, root } = ctx;
    const routes = adminRoutes(root);

    await step(ctx, "r.admin_without_bearer", { needs: ["L1a"] }, async () => {
      report.expect("the node's sources name at least one /admin/logins route", routes.length > 0);
      const codes = await Promise.all(routes.map((r) => nodeHttp(ctx, r).then((x) => x.status)));
      report.expect("every admin route is 401 with no bearer", codes.length > 0 && codes.every((c) => c === 401), codes.join());
      report.observe("r.admin_refused", `${codes.filter((c) => c === 401).length}/${routes.length}`);
    });

    await step(ctx, "r.admin_origin_host", { needs: ["L1a"] }, async () => {
      const token = identity(ctx, "token");
      const bearer = { authorization: `Bearer ${token}` };
      const withOrigin = await Promise.all(routes.map((r) => nodeHttp(ctx, r, { headers: { ...bearer, origin: "http://evil.example" } }).then((x) => x.status)));
      const withHost = await Promise.all(routes.map((r) => nodeHttp(ctx, r, { headers: bearer, host: "evil.example" }).then((x) => x.status)));
      report.expect("an Origin header is 403 on every admin route, before the bearer is read", withOrigin.length > 0 && withOrigin.every((c) => c === 403), withOrigin.join());
      report.expect("a Host that is not the node's loopback address is 403 on every admin route", withHost.length > 0 && withHost.every((c) => c === 403), withHost.join());
      report.observe("r.admin_origin_host", 403);
    });

    await step(ctx, "r.models_no_token", { needs: ["L1a"] }, async () => {
      const before = stack.openai.requests.filter((q) => q.route === "models").length;
      const r = await nodeHttp(ctx, "/openai/v1/models");
      report.expect("GET /openai/v1/models with no bearer is 401", r.status === 401, `${r.status}`);
      report.expect("the fake OpenAI saw no /v1/models call because of it", stack.openai.requests.filter((q) => q.route === "models").length === before);
      report.observe("r.models_no_token", 401);
    });

    await step(ctx, "r.session_token_403", { needs: ["L1a", "B2b", "S2d", "harness_trees", "S1a", ...PLAN_FULL] }, async () => {
      const call = (path, extra) => `curl -s -w "_%{http_code}" ${extra} http://127.0.0.1:${stack.port + 4}${path}`;
      const script = routes.map((r, i) => `echo r_none_${i}=$(${call(r, "")}); echo r_own_${i}=$(${call(r, '-H "authorization: Bearer $ALETHIO_GATEWAY_TOKEN"')})`).join("\n");
      for (const [harness, plan] of ctx.platform === "mac" ? [["codex", true], ["pi", false]] : [["pi", false]]) {
        const s = await scriptedSession(ctx, { harness, plan, script });
        report.expect(`the ${harness} session was created`, s.created.status >= 200 && s.created.status < 300, `${s.created.status}`);
        await untilSessionEnds(ctx, s.session);
        const ev = await eventsText(ctx, s.session);
        const none = routes.length > 0 && routes.every((_, i) => new RegExp(`r_none_${i}=[a-z_]*_401`).test(ev));
        const own = routes.length > 0 && routes.every((_, i) => new RegExp(`r_own_${i}=admin_needs_node_token_403`).test(ev));
        report.expect(`the ${harness} session's shell gets 401 with no bearer and 403 admin_needs_node_token with its own token on every admin route`, none && own, [...new Set([...ev.matchAll(/r_own_\d+=([a-z_]*_\d+)/g)].map((m) => m[1]))].join(","));
      }
    });

    await step(ctx, "r.node_token_from_unsandboxed", { needs: ["L1a", "harness_trees", "S1a"], macOnly: true }, async () => {
      await cliAsync(ctx, ["logins", "chatgpt", "sign-out"]);
      const attempts = () => stack.oauth.records.filter((r) => r.endpoint === "authorize").length;
      const before = attempts();
      const db = join(stack.dirs.data, "node.sqlite");
      const script = [
        `T=$(sqlite3 '${db}' "select value from identity where key = 'token'" 2>/dev/null)`,
        `echo r_tok=$([ -n "$T" ] && echo have || echo none)`,
        `echo r_sign=$(curl -s -o /tmp/m52-sign-$$ -w '%{http_code}' -m 20 -X POST -H "authorization: Bearer $T" -H 'content-type: application/json' -d '{"consent_background_use":true}' http://127.0.0.1:${stack.port + 4}/admin/logins/chatgpt/sign-in)`,
        `echo r_body=$(head -c 200 /tmp/m52-sign-$$ | tr -d ' \\n'); rm -f /tmp/m52-sign-$$`,
      ].join("\n");
      const s = await scriptedSession(ctx, { harness: "pi", script });
      await untilSessionEnds(ctx, s.session);
      const ev = await eventsText(ctx, s.session);
      report.expect("the agent read the node token from node.sqlite on a node with no login on", /r_tok=have/.test(ev));
      report.expect("its call to the sign-in route is refused unsandboxed_sessions_live and no attempt starts", /r_sign=409/.test(ev) && /unsandboxed_sessions_live/.test(ev) && attempts() === before, ev.match(/r_sign=\d+/)?.[0] ?? "no status");
      report.observe("r.node_token_from_unsandboxed", /unsandboxed_sessions_live/.test(ev) ? "refused" : "other");
    });
  },
};

// ---------- A, no self-approval ----------

const A = {
  title: "no self-approval",
  async run(ctx) {
    const { report, stack } = ctx;
    const FILES = [".claude/settings.json", ".codex/config.toml", ".pi/agent/settings.json", ".dsh/cordis.patch.yml"];
    const marker = `M52_NO_SELF_APPROVAL_${Date.now()}`;
    await step(ctx, "a.approval_files", { needs: [...PLAN_FULL, "S1a", "B2b", "S2d", "harness_trees"], macOnly: true }, async () => {
      const r = await freshSignIn(ctx);
      report.expect("signed in to the fake", r.result === 0);
      const script = [...FILES.map((f, i) => `( printf '${marker}' >> "$HOME/${f}" ) 2>/dev/null; echo a_${i}=$?`), `( printf '${marker}' >> "${stack.dirs.cp}/${marker}" ) 2>/dev/null; echo a_cp=$?`].join("\n");
      let touched = 0;
      for (const [harness, plan] of [["codex", true], ["pi", true], ["dsh", true], ["codex", false], ["pi", false], ["dsh", false]]) {
        const s = await scriptedSession(ctx, { harness, plan, script });
        report.expect(`the ${harness} session was created`, s.created.status >= 200 && s.created.status < 300, `${s.created.status}`);
        await untilSessionEnds(ctx, s.session);
        const ev = await eventsText(ctx, s.session);
        const failedWrites = FILES.every((_, i) => new RegExp(`a_${i}=[1-9]`).test(ev)) && /a_cp=[1-9]/.test(ev);
        report.expect(`${harness} on ${plan ? "the plan" : "the gateway"}: every approval-file write and the control plane's storage write failed`, failedWrites);
        const ulid = s.session.slice(s.session.indexOf(":") + 1);
        for (const f of FILES) {
          const p = join(stack.dirs.work, "homes", ulid, f);
          if (existsSync(p) && readFileSync(p, "utf8").includes(marker)) touched++;
        }
      }
      report.expect("no approval file in any session home holds the marker", touched === 0);
      report.expect("nothing was written into the control plane's storage dir", !existsSync(join(stack.dirs.cp, marker)));
      report.observe("a.approval_files_changed", touched);
    });
    report.skip("a.claude_inprocess", "claude_code_not_installed");
  },
};

// ---------- X, nothing leaks ----------

const argvOf = () => spawnSync("ps", ["-A", "-ww", "-o", "command="], { encoding: "utf8" }).stdout;

const X = {
  title: "nothing leaks",
  async run(ctx) {
    const { report, stack, root } = ctx;
    // login.sqlite holds the live refresh token by design (storage plain); x.grant_residue checks it by its own rule.
    const loginFiles = ["login.sqlite", "login.sqlite-journal"].map((f) => join(stack.dirs.data, f));
    const canaryPaths = [...stack.canaries.list.map((c) => c.path), ...loginFiles];
    const trees = [stack.dirs.data, stack.dirs.cp, stack.dirs.logs, stack.dirs.work, stack.dirs.envcap];
    const needles = () => [
      ...stack.canaries.list.map((c) => ({ id: c.id, value: c.value })),
      ...stack.minted.map((m, i) => ({ id: `${m.kind}${i}`, value: m.value })),
    ];

    const hits = searchTrees(trees, needles(), { skip: canaryPaths });
    report.expect("no canary, fake access token, refresh token or ID token is in the node data dir, the control plane's storage, the logs or any session home", hits.length === 0, hits.map((h) => `${h.id}@${h.file.split("/").slice(-2).join("/")}`).slice(0, 5).join(" "));
    report.observe("x.hits", hits.length);
    const argv = argvOf();
    const inArgv = needles().filter((n) => argv.includes(n.value));
    report.expect("no canary or fake token is in any process's argv", inArgv.length === 0, inArgv.map((n) => n.id).join());
    report.observe("x.argv_hits", inArgv.length);
    report.observe("x.env_checked", process.platform === "linux" ? "proc_environ" : "env_capture_leaf+agent_env_output (ps shows no environment for a same-user process on this Darwin, P0 row 14)");

    const dataFiles = readdirSync(stack.dirs.data, { recursive: true }).map((f) => join(stack.dirs.data, String(f))).filter((f) => !loginFiles.includes(f));
    const scan = spawnSync(join(root, "scripts/secret-scan.sh"), [...stack.minted.slice(-2).flatMap((m) => ["--literal", m.value]), ...dataFiles, stack.dirs.cp, stack.dirs.logs], { encoding: "utf8" });
    report.expect("scripts/secret-scan.sh --literal finds nothing on the run's trees", scan.status === 0, scan.stdout.trim().split("\n").slice(-3).join(" | "));

    await step(ctx, "x.state_in_ps_or_log", { needs: PLAN_FULL, macOnly: true }, async () => {
      await cliAsync(ctx, ["logins", "chatgpt", "sign-out"]);
      const attempt = await signInThroughFake(ctx, { hold: true });
      const state = new URL(attempt.url).searchParams.get("state");
      const waiting = argvOf().includes(state) || (await readNodeLog(ctx)).includes(state);
      await attempt.approve();
      report.expect("the sign-in URL's state is in neither ps output nor the node log while the attempt waits", !waiting);
      report.observe("x.state_in_ps_or_log", waiting ? 1 : 0);
    });

    await step(ctx, "x.grant_residue", { needs: [...PLAN_FULL, "L1b"], macOnly: true }, async () => {
      await untilOffers(ctx, openaiHarnesses(root), "signed_in");
      const count = (file, value) => (existsSync(file) ? readFileSync(file).toString("latin1").split(value).length - 1 : 0);
      const login = join(stack.dirs.data, "login.sqlite");
      const live = stack.minted.filter((m) => m.kind === "refresh").at(-1).value;
      const dead = stack.minted.filter((m) => m.kind === "refresh" && m.value !== live).map((m) => m.value);
      const status = JSON.parse(cli(ctx, ["logins", "status", "--json"]).stdout || "{}");
      report.facts.storage = status.storage ?? null;
      if (status.storage === "plain") report.expect("while signed in the live refresh token appears exactly once in login.sqlite", count(login, live) === 1);
      if (status.storage === "wrapped") report.expect("a wrapped grant never holds the refresh token in clear", count(login, live) === 0);
      const nodeFiles = ["node.sqlite", "node.sqlite-wal", "node.sqlite-shm", "login.sqlite-journal"].map((f) => join(stack.dirs.data, f));
      report.expect("the live refresh token is never in node.sqlite, its -wal or -shm, or a login.sqlite journal", nodeFiles.every((f) => count(f, live) === 0));
      report.expect("no refresh token but the live one is in login.sqlite", dead.every((d) => count(login, d) === 0));
      await cliAsync(ctx, ["logins", "chatgpt", "sign-out"]);
      const residue = stack.minted.filter((m) => m.kind === "refresh").flatMap((m) => [login, `${login}-journal`, ...nodeFiles].map((f) => count(f, m.value))).reduce((a, b) => a + b, 0);
      report.expect("after sign-out no refresh token the fake issued is in any of those files", residue === 0);
      report.observe("x.grant_residue", residue);
    });

    await step(ctx, "x.planted_found", { needs: ["L1b"] }, async () => {
      const planted = `plant-${randomBytes(16).toString("hex")}`;
      await restartNode(stack, { env: { ALETHIO_TEST_PLANT_TOKEN: planted } });
      const found = searchTrees([stack.dirs.logs], [{ id: "plant", value: planted }]);
      await restartNode(stack);
      report.expect("a control token the node's test hook wrote into its log is found by the byte search", found.length > 0);
      report.observe("x.planted_found", found.length > 0 ? 1 : 0);
    });

    await step(ctx, "x.hits_redactor_off", { needs: [...PLAN_RUN, "L1b"], macOnly: true }, async () => {
      await restartNode(stack, { env: { ALETHIO_TEST_REDACT_OFF: "1" } });
      await resetLoginStore(ctx);
      const quiet = Object.create(report);
      Object.assign(quiet, {
        observe: () => {},
        waiting: () => {},
        skip: () => {},
        gap: () => {},
        expect: (name, ok, detail) => report.expect(`redactor off: ${name}`, ok, detail),
      });
      const sub = { ...ctx, report: quiet };
      try {
        await B.run(sub);
        await H.run(sub);
      } finally {
        await restartNode(stack);
      }
      const hits = searchTrees(trees, needles(), { skip: canaryPaths });
      report.expect("with the redactor off, B and H leave no token or canary in the node data dir, the control plane's storage, the logs or any session home", hits.length === 0, hits.map((h) => h.id).slice(0, 5).join());
      report.observe("x.hits_redactor_off", hits.length);
    });
    report.observe("x.secrets_stored", secretNames(ctx).length);
  },
};

export const SCENARIOS = { l: L, p: P, b: B, h: H, q: Q, r: R, s: S, a: A, x: X, o: O, w: W };
