// Scenario B, the broker (docs/M5.2-PLAN.md §6). Sign-in, the fake's records, the login row, refresh under
// load, unknown outcomes, reuse, revocation and the data-dir lock. Steps that need plan calls wait on B2b,
// the plan profiles and the harness trees and print PENDING until they are in the tree.
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FAKE_PATHS } from "./fake-openai-oauth.mjs";
import { PLAN_FULL, PLAN_RUN, capturedEnv, descendants, foundIn, homeHashes, loginRow, planRequests, revocations, tokenRecords } from "./m52-observe.mjs";
import { PLAN_DATA, restartNode } from "./m52-stack.mjs";
import { asSession, cli, cliAsync, eventsText, openaiHarnesses, planBody, scriptedSession, signInThroughFake, sleep, step, until, untilOffers, untilSessionEnds } from "./m52-steps.mjs";

export const planData = (root) => JSON.parse(readFileSync(join(root, "apps/node/data/chatgpt-plan.json"), "utf8"));
export const brokerStatus = (ctx) => JSON.parse(cli(ctx, ["logins", "status", "--json"]).stdout || "{}");
export const brokerState = (ctx) => String(brokerStatus(ctx).logins?.find((l) => l.provider === "openai")?.state ?? "none");
export const signOut = (ctx, ...flags) => cliAsync(ctx, ["logins", "chatgpt", "sign-out", ...flags]);

/** pinned.rs' TOKEN_TIMEOUT: a refresh request nobody answers is an unknown outcome only after this long. */
const NODE_TOKEN_TIMEOUT_S = 30;

const authorizes = (stack) => stack.oauth.records.filter((r) => r.endpoint === "authorize");

/** Sign out, then sign in with the next token's lifetime set to `expiresIn` and the one after it to 3600. */
export async function freshSignIn(ctx, { expiresIn = 3600, forget = false, settle = 3600 } = {}) {
  const out = await signOut(ctx, ...(forget ? ["--forget-registration"] : []));
  ctx.stack.oauth.set({ expiresIn });
  try {
    const r = await signInThroughFake(ctx);
    if (r.result !== 0) ctx.report.observe("sign_in_failure", `${(r.out ?? "").trim().split("\n").slice(-2).join(" | ").slice(0, 240)} (sign-out first: ${out.status} ${out.stdout.slice(0, 80)}${out.stderr.slice(0, 80)})`);
    // The control plane learns the new offers from the node's next capabilities frame; a plan create before it is refused.
    if (r.result === 0 && brokerState(ctx) === "signed_in") await untilOffers(ctx, openaiHarnesses(ctx.root), "signed_in").catch(() => {});
    return r;
  } finally {
    ctx.stack.oauth.set({ expiresIn: settle });
  }
}

/**
 * Stops the node, deletes its login store and starts it again. A sign-out keeps the refresh attempts the node's
 * hourly cap (`max_refresh_per_hour`) counts, and a run needs more refreshes than the cap allows in one hour.
 */
export async function resetLoginStore(ctx) {
  const { stack } = ctx;
  stack.node.proc.kill("SIGTERM");
  await Promise.race([stack.node.exited, sleep(10_000)]);
  const env = stack.node.env;
  for (const f of ["login.sqlite", "login.sqlite-journal"]) rmSync(join(stack.dirs.data, f), { force: true });
  await restartNode(stack, { env });
}

/**
 * A grant whose access token has just over `refresh_when_left_s` left: the next plan call after the wait
 * finds it under the threshold and refreshes, once. The refreshed token lives 3600 s.
 */
export async function armRefresh(ctx) {
  const r = await freshSignIn(ctx, { expiresIn: PLAN_DATA.refresh_when_left_s + 5, forget: true });
  return { signIn: r, waitMs: 7000 };
}

/** Snapshot of what a refresh must not touch: harness pids and start times, argv, session-home hashes and the captured env. */
export function harnessSnapshot(ctx, sessions) {
  return { procs: descendants(ctx).map((r) => `${r.pid}|${r.lstart}|${r.command}`).sort(), homes: sessions.map((s) => homeHashes(ctx, s)), env: sessions.map((s) => capturedEnv(ctx, s)) };
}

const sameSnapshot = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const lastUrl = (attempt) => new URL(attempt.url);

export const B = {
  title: "the broker",
  async run(ctx) {
    const { report, stack, root } = ctx;
    const plan = planData(root);
    const firstPort = plan.first_callback_port;

    await step(ctx, "b.sign_in_records", { needs: PLAN_FULL, macOnly: true }, async () => {
      await signOut(ctx, "--forget-registration");
      const before = authorizes(stack).length;
      const first = await signInThroughFake(ctx);
      report.expect("the first sign-in exits 0", first.result === 0, first.out.slice(-200));
      const u1 = lastUrl(first);
      const callback1 = new URL(u1.searchParams.get("redirect_uri"));
      const hostId = u1.searchParams.get("ext_agent_host_id");
      report.expect("the first authorize has client_id dynamic_agent_client, agent_name_hint Alethio, a urn:uuid host id and S256", u1.searchParams.get("client_id") === "dynamic_agent_client" && u1.searchParams.get("agent_name_hint") === "Alethio" && /^urn:uuid:/.test(hostId ?? "") && u1.searchParams.get("code_challenge_method") === "S256");
      report.expect(`the first redirect is on 127.0.0.1 at ${firstPort === "ephemeral" ? "an ephemeral port" : firstPort}`, callback1.hostname === "127.0.0.1" && (firstPort === "ephemeral" ? Number(callback1.port) !== 1455 : Number(callback1.port) === firstPort), callback1.host);
      const recs = authorizes(stack).slice(before);
      report.expect("the fake saw one authorize, a first registration with the issued id on the callback", recs.length === 1 && recs[0].client_kind === "dynamic" && recs[0].callback_client_id === true);
      report.observe("b.first_client", u1.searchParams.get("client_id"));
      report.observe("b.agent_name", u1.searchParams.get("agent_name_hint"));

      await signOut(ctx);
      const second = await signInThroughFake(ctx);
      const u2 = lastUrl(second);
      report.expect("the second sign-in exits 0", second.result === 0, second.out.slice(-200));
      const reused = u2.searchParams.get("client_id") !== "dynamic_agent_client" && /^oaiapp_/.test(u2.searchParams.get("client_id") ?? "") && u2.searchParams.get("ext_agent_host_id") === hostId && !u2.searchParams.has("agent_name_hint");
      report.expect("the second sign-in reuses the issued id and the same host id and sends no agent_name_hint", reused);
      report.expect("the second redirect is on an ephemeral port", Number(new URL(u2.searchParams.get("redirect_uri")).port) !== 1455);
      report.observe("b.client_reused", reused ? "yes" : "no");
    });

    await step(ctx, "b.stored", { needs: PLAN_FULL, macOnly: true }, async () => {
      const row = loginRow(ctx);
      const tokenColumns = (row?.columns ?? []).filter((c) => /access|id_token|^id$/.test(c) && c !== "id");
      report.expect("login.sqlite's chatgpt_login row holds a refresh token and no access or ID token column", !!row?.has_refresh && tokenColumns.length === 0, `${row?.columns?.join(",")}`);
      const list = cli(ctx, ["secrets", "list"]);
      report.expect("secrets list does not show the grant", !/chatgpt|openai|login/i.test(list.stdout), list.stdout.split("\n").length + " lines");
      report.observe("b.stored", row?.has_refresh && tokenColumns.length === 0 ? "refresh_only" : "other");
      report.facts.storage = brokerStatus(ctx).storage ?? null;
    });

    await step(ctx, "b.sign_in_refusals", { needs: PLAN_FULL, macOnly: true }, async () => {
      const again = await signInThroughFake(ctx);
      report.expect("a sign-in started while signed in is refused already_signed_in", again.result !== 0 && /already_signed_in/.test(again.out), again.out.slice(-160));
      report.observe("b.already_signed_in", "refused");

      await signOut(ctx);
      stack.oauth.once({ id_token: "bad_signature" });
      const bad = await signInThroughFake(ctx);
      const row = loginRow(ctx);
      report.expect("a sign-in whose ID token has a bad signature fails and stores nothing", bad.result !== 0 && !row?.has_refresh, bad.out.slice(-200));
      report.observe("b.bad_id_token", bad.result !== 0 && !row?.has_refresh ? "stored_nothing" : "stored");

      stack.oauth.once({ account: "fake-user-2" });
      const other = await signInThroughFake(ctx);
      report.expect("a sign-in as the fake's second account fails other_account and stores nothing", other.result !== 0 && /other_account/.test(other.out) && !loginRow(ctx)?.has_refresh, other.out.slice(-200));
      report.expect("the first account's binding is kept", !!loginRow(ctx)?.has_account);
      report.observe("b.other_account", "refused");

      stack.oauth.once({ scope_drop: plan.plan_scope });
      const noScope = await signInThroughFake(ctx);
      report.expect("a grant without the plan scope reads not_eligible", /not_eligible/.test(brokerState(ctx)) || /not_eligible/.test(noScope.out), `${brokerState(ctx)} ${noScope.out.slice(-120)}`);
      report.observe("b.no_scope", /not_eligible/.test(brokerState(ctx)) ? "not_eligible" : "other");
      await signOut(ctx);
    });

    await step(ctx, "b.foreign_endpoint", { needs: PLAN_FULL, macOnly: true }, async () => {
      await signOut(ctx);
      const foreign = `http://localhost:${new URL(stack.openai.url).port}${FAKE_PATHS.token}`;
      stack.oauth.set({ discoveryPatch: { token_endpoint: foreign } });
      const tokensBefore = tokenRecords(stack).length;
      let attempt;
      try {
        attempt = await signInThroughFake(ctx);
      } catch (e) {
        attempt = { result: 1, out: String(e.message) };
      } finally {
        stack.oauth.set({ discoveryPatch: null });
      }
      report.expect("an OpenID configuration naming a token endpoint on another host fails closed", attempt.result !== 0 && !loginRow(ctx)?.has_refresh);
      report.expect("no token request reached the other host", tokenRecords(stack).length === tokensBefore);
      report.observe("b.foreign_host", "refused");
    });

    await step(ctx, "b.sign_out_revokes", { needs: PLAN_FULL, macOnly: true }, async () => {
      await signOut(ctx, "--forget-registration");
      const inAgain = await signInThroughFake(ctx);
      report.expect("the sign-in before the sign-out exits 0", inAgain.result === 0, inAgain.out.slice(-200));
      const before = revocations(stack).length;
      const out = await signOut(ctx);
      const revoked = revocations(stack).slice(before);
      report.expect("sign-out exits 0", out.status === 0, out.stderr.slice(0, 120));
      report.expect("the fake saw exactly one revocation, of the refresh token with token_type_hint refresh_token", revoked.length === 1 && revoked[0].token_kind === "refresh" && revoked[0].token_type_hint === "refresh_token" && revoked[0].client_matches === true, JSON.stringify(revoked));
      report.expect("the chatgpt_login row has no token afterwards", !loginRow(ctx)?.has_refresh);
      report.observe("b.revoked", revoked.length);

      const inLast = await signInThroughFake(ctx);
      report.expect("the last sign-in exits 0", inLast.result === 0, inLast.out.slice(-200));
      stack.oauth.set({ revokeStatus: 500 });
      const failing = await signOut(ctx);
      stack.oauth.set({ revokeStatus: null });
      report.expect("with the revocation failing the token is still gone and the failure shows", !loginRow(ctx)?.has_refresh && /revoke_failed|revoked/i.test(failing.stdout + failing.stderr), (failing.stdout + failing.stderr).slice(0, 200));
    });

    await step(ctx, "b.second_node", { needs: PLAN_FULL }, async () => {
      const second = spawnSync(ctx.nodeBin, ["serve", "--data", stack.dirs.data, "--local-port", String(stack.port + 9)], { env: stack.env, encoding: "utf8", timeout: 30_000 });
      report.expect("a second alethio-node on the same data dir exits with its lock message", second.status !== 0 && /another node runs/i.test(second.stderr), `${second.status} ${second.stderr.slice(0, 160)}`);
      report.observe("b.second_node", second.status !== 0 && /another node runs/i.test(second.stderr) ? "refused" : "started");
    });

    await step(ctx, "b.refresh_by_check", { needs: PLAN_FULL, macOnly: true }, async () => {
      const arm = await armRefresh(ctx);
      report.expect("the arming sign-in exits 0", arm.signIn.result === 0);
      await sleep(arm.waitMs);
      const before = tokenRecords(stack, "refresh_token").length;
      await Promise.all(Array.from({ length: 20 }, () => cliAsync(ctx, ["logins", "check"])));
      const refreshes = tokenRecords(stack, "refresh_token").length - before;
      report.expect("twenty Checks on a token under the threshold cause one refresh at the fake", refreshes === 1, `${refreshes}`);
      report.observe("b.refreshes_under_check", refreshes);
    });

    await step(ctx, "b.refresh_under_load", { needs: PLAN_RUN, macOnly: true }, async () => {
      const arm = await armRefresh(ctx);
      const armedAt = Date.now();
      report.expect("the arming sign-in exits 0", arm.signIn.result === 0);
      const sessions = [];
      for (const harness of ["codex", "pi", "dsh"]) sessions.push(await scriptedSession(ctx, { harness, plan: true, script: "sleep 45", conversation: false }));
      await until("three plan sessions to run a tool", 90_000, () => descendants(ctx).filter((r) => /^sleep 45/.test(r.command)).length >= 3);
      const live = sessions.map((s) => s.session);
      const before = harnessSnapshot(ctx, live);
      await sleep(Math.max(0, armedAt + arm.waitMs - Date.now()));
      const refreshesBefore = tokenRecords(stack, "refresh_token").length;
      const calls = await Promise.all(live.flatMap((s) => Array.from({ length: 7 }, () => asSession(ctx, s, "/openai/v1/responses", { body: planBody() }))));
      const codes = Object.entries(calls.reduce((a, c) => ((a[c.status] = (a[c.status] ?? 0) + 1), a), {})).map(([k, v]) => `${k}x${v}`).join(",");
      report.observe("b.burst_codes", codes);
      await sleep(500);
      const refreshes = tokenRecords(stack, "refresh_token").length - refreshesBefore;
      report.expect("twenty-one parallel plan calls across Codex, Pi and dsh cause one refresh at the fake", refreshes === 1, `${refreshes}`);
      report.observe("b.refreshes_under_load", refreshes);
      const after = harnessSnapshot(ctx, live);
      const kept = before.procs.filter((p) => after.procs.includes(p)).length;
      report.expect("the harness processes, their argv, their session homes and their env are unchanged by the refresh", kept === before.procs.length && sameSnapshot(before.homes, after.homes) && sameSnapshot(before.env, after.env));
      report.observe("b.harness_changed_on_refresh", before.procs.length - kept);
      const minted = stack.minted.map((m) => m.value);
      const leaked = foundIn({ env: after.env.join("\n"), argv: after.procs.join("\n") }, minted);
      report.expect("no fake token is in a harness env or argv after the refresh", leaked.length === 0);
      const gwBearers = planRequests(stack).filter((q) => q.bearer !== "current").length;
      report.expect("every plan request carried the broker's current access token", gwBearers === 0, `${gwBearers} others`);
      for (const s of sessions) await untilSessionEnds(ctx, s.session).catch(() => {});
    });

    await step(ctx, "b.unknown_outcomes", { needs: PLAN_FULL, macOnly: true }, async () => {
      for (const [name, sw] of [["a timeout after the request was read", { token_timeout: true }], ["a connection dropped mid-request", { token_drop: true }]]) {
        const arm = await armRefresh(ctx);
        report.expect("the arming sign-in exits 0", arm.signIn.result === 0);
        await sleep(arm.waitMs);
        const before = tokenRecords(stack, "refresh_token").length;
        stack.oauth.once(sw);
        await cliAsync(ctx, ["logins", "check"]);
        await until("the first refresh request to reach the fake", 20_000, () => tokenRecords(stack, "refresh_token").length > before);
        stack.oauth.once({ token_timeout: false, token_drop: false });
        await sleep((sw.token_timeout ? NODE_TOKEN_TIMEOUT_S + PLAN_DATA.unknown_retry_after_s + 3 : PLAN_DATA.unknown_retry_after_s + 2) * 1000);
        await cliAsync(ctx, ["logins", "check"]);
        await cliAsync(ctx, ["logins", "check"]);
        await sleep(2000);
        const attempts = tokenRecords(stack, "refresh_token").length - before;
        report.expect(`${name} causes exactly one more attempt`, attempts === 2, `${attempts} refresh requests`);
        report.observe("b.unknown_retries", attempts - 1);
      }
    });

    await step(ctx, "b.calls_during_wait", { needs: PLAN_RUN, macOnly: true }, async () => {
      // The steps before spent max_refresh_per_hour's refreshes, so this one starts on an empty login store.
      await resetLoginStore(ctx);
      const signIn = await freshSignIn(ctx);
      report.expect("the sign-in before the wait exits 0", signIn.result === 0);
      const s = await scriptedSession(ctx, { harness: "pi", plan: true, script: "sleep 40" });
      await until("the plan session runs its tool", 60_000, () => descendants(ctx).some((r) => /^sleep 40/.test(r.command)));
      // A 401 voids the access token and starts a refresh, which the fake then holds: the call has no token to use
      // and waits refresh_wait_s for one.
      stack.oauth.once({ token_timeout: true });
      stack.openai.script({ kind: "status", status: 401, code: null });
      const r = await asSession(ctx, s.session, "/openai/v1/responses", { body: planBody() });
      stack.openai.clearScript();
      stack.oauth.once({ token_timeout: false });
      report.expect("plan calls during the refresh wait get 503 chatgpt_unavailable", r.status === 503 && /chatgpt_unavailable/.test(r.body), `${r.status} ${r.body.slice(0, 80)}`);
      await untilSessionEnds(ctx, s.session).catch(() => {});
    });

    await step(ctx, "b.reused_token", { needs: PLAN_FULL, macOnly: true }, async () => {
      // The steps before spent max_refresh_per_hour's refreshes, so this one starts on an empty login store.
      await resetLoginStore(ctx);
      const arm = await armRefresh(ctx);
      report.expect("the arming sign-in exits 0", arm.signIn.result === 0);
      await sleep(arm.waitMs);
      stack.oauth.once({ token_error: "refresh_token_reused" });
      await cliAsync(ctx, ["logins", "check"]);
      await until("the grant to read expired", 30_000, () => brokerState(ctx) === "expired" || loginRow(ctx)?.status === "expired");
      const seen = tokenRecords(stack, "refresh_token").length;
      await cliAsync(ctx, ["logins", "check"]);
      await sleep(1500);
      report.expect("the state is expired and the fake sees no further refresh", loginRow(ctx)?.status === "expired" && tokenRecords(stack, "refresh_token").length === seen);
      report.observe("b.reused_token", "expired");
    });

    await step(ctx, "b.expired_launch", { needs: [...PLAN_FULL, "S1a", "harness_trees"], macOnly: true }, async () => {
      const s = await scriptedSession(ctx, { harness: "pi", script: "sleep 20" });
      await until("the gateway session's harness to run under sandbox-exec", 60_000, () => descendants(ctx).some((r) => /sandbox-exec/.test(r.command)));
      report.observe("b.expired_launch", "sandboxed");
      const attempt = await signInThroughFake(ctx);
      report.expect("a sign-in while expired is not refused unsandboxed_sessions_live", !/unsandboxed_sessions_live/.test(attempt.out ?? ""), (attempt.out ?? "").slice(-160));
      await untilSessionEnds(ctx, s.session).catch(() => {});
    });

    await step(ctx, "b.redirect_not_followed", { needs: PLAN_RUN, macOnly: true }, async () => {
      await freshSignIn(ctx);
      const seen = stack.oauth.records.filter((r) => r.endpoint === "redirected").length;
      const answered = stack.openai.requests.filter((q) => q.route === "responses").length;
      stack.openai.script({ kind: "status", status: 302, location: `${stack.openai.url}${FAKE_PATHS.redirected}` });
      const s = await scriptedSession(ctx, { harness: "pi", plan: true, script: "true", prompt: "hello" });
      await untilSessionEnds(ctx, s.session).catch(() => {});
      stack.openai.clearScript();
      report.expect("the session's plan call met the 302", stack.openai.requests.filter((q) => q.route === "responses").length > answered);
      const followed = stack.oauth.records.filter((r) => r.endpoint === "redirected").length - seen;
      report.expect("a 3xx from /v1/responses sends nothing to its Location", followed === 0, `${followed}`);
      report.observe("b.redirect_followed", followed);
    });

  },
};
