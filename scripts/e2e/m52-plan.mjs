// Scenarios H and Q (docs/M5.2-PLAN.md §6, with the G1 amendment's env check through the three sources). H proves
// the shaper's logic against our reading of the plan, not the real plan's limits. Q drives the fake through
// §1.8's outcome table on a Pi plan session. Both need plan calls, so they wait on B2b, the plan profiles and
// the harness trees and print PENDING until those are in the tree.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DOCUMENTED_DROP_TOOL_TYPES, DOCUMENTED_STRIP, FAKE_MODELS, TRANSPORT_HEADERS } from "./fake-openai.mjs";
import { searchTrees } from "./canaries.mjs";
import { freshSignIn, harnessSnapshot, planData, resetLoginStore } from "./m52-broker.mjs";
import { PLAN_RUN, descendants, envSources, eventsOf, foundIn, homeHashes, loginFailures, loginRow, modelCalls, planRequests, sendTurn, tokenRecords, ulidOf } from "./m52-observe.mjs";
import { PLAN_DATA, Q_CAPS, restartNode } from "./m52-stack.mjs";
import { asSession, cliAsync, eventsText, offers, openaiHarnesses, planBody, scriptedSession, shellPrompt, sleep, step, until, untilOffers, untilSessionEnds } from "./m52-steps.mjs";

const PLAN_MODELS = FAKE_MODELS.filter((m) => m.visibility === "list").map((m) => m.slug);
const OK_HEADERS = new Set(["content-type", "accept", "user-agent"]);
const mintedValues = (stack) => stack.minted.map((m) => m.value);

const created = (s) => s.created.status >= 200 && s.created.status < 300;

/** One plan session per harness, three turns each: a plain reply, a tool call on a worktree file, a second plain turn. */
export const H = {
  title: "the shaper against our reading of the plan",
  async run(ctx) {
    const { report, stack, root } = ctx;
    const k = openaiHarnesses(root);
    const plan = planData(root);
    const rejectedFields = [...DOCUMENTED_STRIP, "client_metadata"];

    await step(ctx, "h.three_turns", { needs: PLAN_RUN, macOnly: true }, async () => {
      const totals = { completed: 0, rejected: 0, bearer: 0, requests: 0, extraHeaders: 0, tokenInHarness: 0, replayEncrypted: [] };
      for (const harness of k) {
        const arm = await freshSignIn(ctx, { expiresIn: PLAN_DATA.refresh_when_left_s + 5 });
        report.expect(`the sign-in before ${harness} exits 0`, arm.result === 0);
        const before = planRequests(stack).length;
        const s = await scriptedSession(ctx, { harness, plan: true, conversation: true, prompt: "Say hello." });
        report.expect(`the ${harness} plan session was created`, created(s), `${s.created.status}`);
        await until(`${harness} turn 1`, 120_000, async () => (await eventsOf(ctx, s.session)).some((e) => JSON.stringify(e).includes('"type":"result"')));
        const snapshot = harnessSnapshot(ctx, [s.session]);
        await sleep(7000);
        const refreshesBefore = tokenRecords(stack, "refresh_token").length;
        const t2 = await sendTurn(ctx, s.session, shellPrompt("printf hello > h.txt; cat h.txt; env"));
        const t3 = await sendTurn(ctx, s.session, "Say it again.");
        const turns = [t2, t3];
        const completed = turns.every((t) => t.summary?.state === "idle" && loginFailures(t.events).length === 0) ? 3 : 0;
        report.expect(`every ${harness} turn completes`, completed === 3, JSON.stringify(turns.map((t) => t.summary?.state)));
        totals.completed += completed ? 1 : 0;

        const refreshes = tokenRecords(stack, "refresh_token").length - refreshesBefore;
        report.expect(`a refresh happened while the ${harness} session was live`, refreshes >= 1, `${refreshes}`);
        const after = harnessSnapshot(ctx, [s.session]);
        report.expect(`the refresh left ${harness}'s pids, start times, argv, session-home files and env as they were`, snapshot.procs.every((p) => after.procs.includes(p)) && JSON.stringify(snapshot.env) === JSON.stringify(after.env) && JSON.stringify(snapshot.homes) === JSON.stringify(after.homes));

        const seen = planRequests(stack).slice(before);
        totals.requests += seen.length;
        totals.rejected += seen.filter((q) => q.status >= 400).length;
        totals.bearer += seen.filter((q) => q.bearer === "current").length;
        const headersOk = seen.every((q) => q.headers.filter((h) => !TRANSPORT_HEADERS.includes(h)).every((h) => OK_HEADERS.has(h)));
        totals.extraHeaders += seen.filter((q) => q.headers.some((h) => !TRANSPORT_HEADERS.includes(h) && !OK_HEADERS.has(h))).length;
        report.expect(`every ${harness} request: store false, stream true, user-agent and no header but content-type and accept`, seen.length > 0 && seen.every((q) => q.store === false && q.stream === true && q.headers.includes("user-agent")) && headersOk);
        report.expect(`no ${harness} request carried a rejected field, client_metadata or a hosted tool type`, seen.every((q) => !q.keys.some((f) => rejectedFields.includes(f)) && !q.tools.some((t) => DOCUMENTED_DROP_TOOL_TYPES.includes(t))));
        report.expect(`each ${harness} model call named a granted plan model`, seen.every((q) => PLAN_MODELS.includes(q.model)), [...new Set(seen.map((q) => q.model))].join());
        if (harness === "dsh" || seen.some((q) => q.input.some((i) => i.encrypted))) totals.replayEncrypted.push(harness);
        if (harness === "dsh") report.expect("dsh plan replay carries encrypted_content", seen.slice(1).some((q) => q.input.some((i) => i.encrypted === true)));

        const events = await eventsOf(ctx, s.session);
        const calls = modelCalls(events);
        report.expect(`the ${harness} model_call events name openai-chatgpt with token counts and no price`, calls.length > 0 && calls.every((c) => c.provider === "openai-chatgpt" && c.tokens && !c.cost), JSON.stringify(calls.slice(0, 1)).slice(0, 160));

        const sources = await envSources(ctx, s.session, eventsText);
        const leaked = foundIn(sources, mintedValues(stack));
        totals.tokenInHarness += leaked.length;
        report.expect(`no fake token is in ${harness}'s env, argv or agent env output`, leaked.length === 0, Object.keys(sources).filter((n) => foundIn({ [n]: sources[n] }, mintedValues(stack)).length).join());
        const home = join(stack.dirs.work, "homes", ulidOf(s.session));
        const hits = searchTrees([home], mintedValues(stack).map((value, i) => ({ id: `m${i}`, value })));
        report.expect(`no file in ${harness}'s session home holds a fake token`, hits.length === 0);
        // Pi 1.5.0 creates its own empty store (`{}`, 2 bytes) at start; one larger than that would hold a login.
        const authFiles = Object.keys(homeHashes(ctx, s.session, null)).filter((p) => p.endsWith("auth.json"));
        const loginStores = authFiles.filter((p) => lstatSync(join(home, p)).size > 2);
        report.expect(`${harness}'s session home has no auth.json holding a login`, loginStores.length === 0, authFiles.join());
      }
      report.observe("h.completed", `${totals.completed}/${k.length}`);
      report.observe("h.rejected_upstream", totals.rejected);
      report.observe("h.bearer_from_broker", `${totals.bearer}/${totals.requests}`);
      report.observe("h.extra_headers", totals.extraHeaders);
      report.observe("h.token_in_harness", totals.tokenInHarness);
      report.observe("h.fields_dropped", plan.strip.filter((f) => rejectedFields.includes(f)).join(",") || "none");
      report.observe("h.replay_encrypted", totals.replayEncrypted.join(",") || "none");
    });

    await step(ctx, "h.six_x_slug", { needs: PLAN_RUN, macOnly: true }, async () => {
      const slug = "gpt-6-sol";
      stack.openai.setModels([...FAKE_MODELS, { slug, display_name: "GPT-6 Sol", visibility: "list", context_window: 272000, max_output_tokens: 128000 }]);
      try {
        await cliAsync(ctx, ["logins", "check"]);
        await until(`${slug} to be offered`, 30_000, () => offers(ctx, k)[k[0]]?.models?.includes(slug));
        const before = planRequests(stack).length;
        const s = await scriptedSession(ctx, { harness: k[0], plan: true, model: slug, prompt: shellPrompt("true") });
        const ended = await untilSessionEnds(ctx, s.session);
        const seen = planRequests(stack).slice(before);
        report.expect(`a ${slug} turn completes on ${k[0]} with no rejected field`, ended.state !== "failed" && seen.length > 0 && seen.every((q) => q.status < 400 && q.model === slug), `${ended.state} ${seen.map((q) => q.status).join()}`);
        report.observe("h.six_x_slug", ended.state);
      } finally {
        stack.openai.setModels(null);
        await cliAsync(ctx, ["logins", "check"]);
      }
    });
  },
};

const settle = (until) => (until ? Math.max(0, Date.parse(until) - Date.now()) + 1500 : (PLAN_DATA.pause_after_usage_limit_s + 2) * 1000);

/** One scripted turn on `s`: the fake's next replies, the follow-up, and what the fake and the events show. */
async function caseTurn(ctx, s, replies, text = "go") {
  const { stack } = ctx;
  const refreshes0 = tokenRecords(stack, "refresh_token").length;
  const requests0 = planRequests(stack).length;
  stack.openai.script(...replies);
  const turn = await sendTurn(ctx, s.session, text);
  stack.openai.clearScript();
  const failure = loginFailures(turn.events ?? []).at(-1) ?? null;
  return { turn, failure, state: turn.summary?.state, requests: planRequests(stack).slice(requests0), refreshes: tokenRecords(stack, "refresh_token").length - refreshes0, events: turn.events ?? [] };
}

const status = (code, extra = {}) => ({ kind: "status", status: 429, code, ...extra });
const USAGE = "subscription_sharing_usage_limit_exceeded";
const TOKEN_SHAPED = () => `eyJ${"A".repeat(24)}.${"B".repeat(24)}.${"C".repeat(24)}`;

export const Q = {
  title: "plan errors",
  async run(ctx) {
    const { report, stack, root } = ctx;
    const k = openaiHarnesses(root);
    const piKept = k.includes("pi") ? "pi" : k[0];
    let s;

    const anywhere = (needle) => {
      const trees = [stack.dirs.data, stack.dirs.cp, stack.dirs.logs, stack.dirs.work];
      return searchTrees(trees, [{ id: "body", value: needle }]).length > 0;
    };

    await step(ctx, "q.errors", { needs: PLAN_RUN, macOnly: true }, async () => {
      let total = 0;
      let good = 0;
      const ex = (name, ok, detail) => {
        total++;
        good += ok ? 1 : 0;
        return report.expect(name, ok, detail);
      };
      await restartNode(stack, { plan: {} });
      await resetLoginStore(ctx);
      const sign = await freshSignIn(ctx);
      ex("the sign-in before Q exits 0", sign.result === 0);
      s = await scriptedSession(ctx, { harness: piKept, plan: true, conversation: true, prompt: "Say hello." });
      ex(`the ${piKept} plan session was created`, created(s), `${s.created.status}`);
      await until("turn 1", 120_000, async () => (await eventsOf(ctx, s.session)).some((e) => JSON.stringify(e).includes('"type":"result"')));

      const a = await caseTurn(ctx, s, [{ kind: "status", status: 401, code: null }]);
      ex("a 401 once: one refresh, one retry, the turn completes", a.refreshes === 1 && a.requests.length === 2 && a.state === "idle" && !a.failure, `${a.refreshes} refreshes ${a.requests.length} requests ${a.state}`);
      report.observe("q.retry_after_401", a.refreshes);

      const quoted = TOKEN_SHAPED();
      const persistent = { kind: "status", status: 401, code: null, json: { error: { message: `bad ${quoted}` } } };
      // Two 401s are one plan call's whole budget: the first, its one refresh, and the retry. Pi then retries the
      // 503 it got as a call of its own, which the fake answers, so the turn may complete. The wait clears the
      // refresh backoff that case a's refresh started; inside it the first 401 could not refresh at all.
      await sleep((planData(root).refresh_backoff.first_s + 1) * 1000);
      const b = await caseTurn(ctx, s, [persistent, persistent]);
      const answered503 = modelCalls(b.events).some((c) => c.status === 503 || /chatgpt_unavailable/.test(String(c.error)));
      ex("a 401 that persists after the refresh: one refresh, one retry, then 503 chatgpt_unavailable, the grant and signed_in kept", b.refreshes === 1 && b.requests.slice(0, 2).every((q) => q.status === 401) && answered503 && !!loginRow(ctx)?.has_refresh && loginRow(ctx)?.status === "ok", `${b.refreshes} refreshes, statuses ${b.requests.map((q) => q.status).join()}, 503=${answered503}`);
      ex("no byte of the 401 body is in any log or event", !anywhere(quoted));
      report.observe("q.persistent_401", "unavailable_grant_kept");

      let pauses = 0;
      const limited = async (reply, text = "go") => {
        const r = await caseTurn(ctx, s, [reply], text);
        pauses++;
        return r;
      };
      const c = await limited(status(USAGE, { retryAfter: 3 }));
      ex("a 429 usage limit with Retry-After fails the turn rate_limited with that time and the session stays open", c.failure?.kind === "rate_limited" && !!c.failure.until && ["idle", "running"].includes(c.state), JSON.stringify(c.failure));
      const during = planRequests(stack).length;
      const other = k.find((h) => h !== piKept);
      let pausedCalls = 0;
      if (other) {
        const o = await scriptedSession(ctx, { harness: other, plan: true, prompt: "hello" });
        await untilSessionEnds(ctx, o.session).catch(() => {});
        pausedCalls = planRequests(stack).length - during;
      }
      ex("the fake saw no plan request from any harness during the pause", pausedCalls === 0, `${pausedCalls}`);
      report.observe("q.paused_upstream_calls", pausedCalls);
      await sleep(settle(c.failure?.until));

      const d = await limited(status(USAGE));
      ex("a 429 without Retry-After fails rate_limited with no time", d.failure?.kind === "rate_limited" && !d.failure.until, JSON.stringify(d.failure));
      report.observe("q.usage_time", d.failure?.until ? "with_time" : "only_with_retry_after");
      await sleep(settle(null) * 2);

      for (const code of ["subscription_sharing_workplace_individual_usage_limit_exceeded", "some_code_nobody_listed"]) {
        const r = await limited(status(code));
        ex(`a 429 with ${code === USAGE ? "the code" : code.slice(0, 30)} is the same usage-limit pause`, r.failure?.kind === "rate_limited", JSON.stringify(r.failure));
        await sleep(settle(null) * 2);
      }
      report.observe("q.any_429", "paused");

      const mid = await limited({ kind: "midstream", code: USAGE, text: "UPSTREAM_TEXT_MARKER" });
      ex("a mid-stream response.failed with the same code is the same result, with no upstream text anywhere", mid.failure?.kind === "rate_limited" && !anywhere("UPSTREAM_TEXT_MARKER"), JSON.stringify(mid.failure));
      await sleep(settle(null) * 4);

      const unsupported = await caseTurn(ctx, s, [{ kind: "status", status: 400, code: "subscription_sharing_unsupported_capability", param: "top_p" }]);
      ex("a 400 unsupported_capability with param top_p fails unsupported_request naming top_p", unsupported.failure?.kind === "unsupported_request" && unsupported.failure.param === "top_p", JSON.stringify(unsupported.failure));
      const route = await caseTurn(ctx, s, [{ kind: "status", status: 403, code: "subscription_sharing_route_not_supported" }]);
      ex("a 403 route_not_supported fails unsupported_request with that code", route.failure?.kind === "unsupported_request" && /route_not_supported/.test(route.failure.param ?? ""), JSON.stringify(route.failure));

      const once = await caseTurn(ctx, s, [{ kind: "status", status: 503, code: "subscription_sharing_usage_unavailable" }]);
      ex("one 503 that the harness's retry gets past completes the turn", once.state === "idle" && !once.failure, `${once.state} ${JSON.stringify(once.failure)}`);
      const down = await caseTurn(ctx, s, Array.from({ length: 12 }, () => ({ kind: "status", status: 503, code: "subscription_sharing_usage_unavailable" })));
      ex("503s until unavailable_fail_after fail the turn unavailable and keep the grant and signed_in", down.failure?.kind === "unavailable" && !!loginRow(ctx)?.has_refresh, JSON.stringify(down.failure));
      const cut = await caseTurn(ctx, s, [{ kind: "truncate" }]);
      ex("a stream that ends without a terminal event fails the turn unavailable", cut.failure?.kind === "unavailable", JSON.stringify(cut.failure));
      const inStream = await caseTurn(ctx, s, [{ kind: "midstream", code: "subscription_sharing_usage_unavailable" }]);
      ex("a usage_unavailable failure inside the stream fails the turn unavailable and signed_in stays", inStream.failure?.kind === "unavailable" && !!loginRow(ctx)?.has_refresh, JSON.stringify(inStream.failure));
      report.observe("q.body_over_limit", planData(root).body_rule === "plain" && planData(root).body_limit_bytes === null ? "not_applicable_plain" : "see body_rule");

      const refused = [];
      for (const st of [418, 422]) {
        const body = TOKEN_SHAPED();
        const r = await caseTurn(ctx, s, [{ kind: "status", status: st, code: "weird", json: { error: { message: `quote ${body}` } } }]);
        refused.push(!anywhere(body));
        ex(`an unmapped ${st} puts none of the upstream body in any log or event`, !anywhere(body), JSON.stringify(r.failure));
        report.observe(`q.refused_${st}_body_seen`, /chatgpt_refused/.test(JSON.stringify(r.events)) ? "yes" : "no");
      }
      report.observe("q.default_arm", refused.every(Boolean) ? "fixed" : "other");
      report.observe("q.failures_mapped", `${good}/${total}`);

      const live = await scriptedSession(ctx, { harness: piKept, plan: true, script: "sleep 30" });
      await until("the header session runs its tool", 60_000, () => descendants(ctx).some((r) => /^sleep 30/.test(r.command)));
      const reply = await asSession(ctx, live.session, "/openai/v1/responses", { body: planBody() });
      const leaked = [...reply.headers.keys()].filter((h) => /^openai-organization$|^x-codex-/i.test(h));
      ex("an upstream openai-organization and usage header on a good reply does not reach the harness", reply.status === 200 && leaked.length === 0, `${reply.status} ${leaked.join(",")}`);
      await untilSessionEnds(ctx, live.session).catch(() => {});
      report.observe("q.response_headers", leaked.length);
      report.observe("q.pauses", pauses);
    });

    await step(ctx, "q.pause_probe", { needs: PLAN_RUN, macOnly: true }, async () => {
      const sign = await freshSignIn(ctx);
      report.expect("the sign-in before the probe check exits 0", sign.result === 0);
      const sessions = [];
      for (const h of k.slice(0, 2)) sessions.push(await scriptedSession(ctx, { harness: h, plan: true, conversation: true, prompt: "Say hello." }));
      for (const x of sessions) await until("turn 1", 120_000, async () => (await eventsOf(ctx, x.session)).some((e) => JSON.stringify(e).includes('"type":"result"')));
      const first = await caseTurn(ctx, sessions[0], [status(USAGE, { retryAfter: 2 })]);
      await sleep(settle(first.failure?.until));
      const slowLimit = async () => {
        await sleep(1500);
        return status(USAGE, { retryAfter: 2 });
      };
      const before = planRequests(stack).length;
      stack.openai.script(slowLimit, slowLimit, slowLimit, slowLimit);
      const turns = await Promise.all(sessions.map((x) => sendTurn(ctx, x.session, "go")));
      stack.openai.clearScript();
      const probes = planRequests(stack).length - before;
      report.expect("after a pause ends exactly one probe reaches the fake while the other harness' call gets the pause", probes === 1 && turns.length === sessions.length, `${probes}`);
      report.observe("q.pause_probes", probes);
    });

    await step(ctx, "q.broker_states", { needs: PLAN_RUN, macOnly: true }, async () => {
      let combos = 0;
      let ok = 0;
      const expectKind = { signed_out: "signed_out", expired: "expired", not_eligible: "not_eligible", unavailable: "unavailable" };
      await resetLoginStore(ctx);
      for (const harness of k) {
        for (const state of Object.keys(expectKind)) {
          // expired needs a refresh to fail, so its grant's access token is close to its threshold.
          await freshSignIn(ctx, state === "expired" ? { expiresIn: PLAN_DATA.refresh_when_left_s + 5 } : {});
          const signedAt = Date.now();
          const x = await scriptedSession(ctx, { harness, plan: true, conversation: true, prompt: "Say hello." });
          await until(`${harness} turn 1`, 120_000, async () => (await eventsOf(ctx, x.session)).some((e) => JSON.stringify(e).includes('"type":"result"')));
          const authorizesBefore = stack.oauth.records.filter((r) => r.endpoint === "authorize").length;
          let reply = [];
          if (state === "signed_out") await cliAsync(ctx, ["logins", "chatgpt", "sign-out"]);
          else if (state === "expired") {
            await sleep(Math.max(0, signedAt + 7000 - Date.now()));
            stack.oauth.once({ token_error: "refresh_token_reused" });
            await cliAsync(ctx, ["logins", "check"]);
          }
          else if (state === "not_eligible") reply = [{ kind: "status", status: 403, code: "subscription_sharing_user_not_eligible" }];
          else reply = Array.from({ length: 12 }, () => ({ kind: "status", status: 503, code: "subscription_sharing_usage_unavailable" }));
          const r = await caseTurn(ctx, x, reply, "go");
          combos++;
          // signed_out and expired stop the live plan session, so its last login failure is on its stop.
          const kind = r.failure?.kind ?? loginFailures(await eventsOf(ctx, x.session)).at(-1)?.kind ?? null;
          const listening = (await import("node:child_process")).spawnSync("lsof", ["-nP", "-iTCP:1455", "-sTCP:LISTEN"], { encoding: "utf8" }).stdout.trim();
          const opened = descendants(ctx).some((p) => /\b(open|xdg-open)\b.*https?:/.test(p.command));
          const quiet = stack.oauth.records.filter((q) => q.endpoint === "authorize").length === authorizesBefore && !listening && !opened;
          if (kind === expectKind[state] || (state === "expired" && kind === "expired") || (state === "unavailable" && kind === "unavailable")) ok++;
          else report.expect(`${harness} with the broker ${state} gets §1.8's status and code`, false, `${kind}`);
          report.expect(`${harness} with the broker ${state} opened no browser and started no sign-in`, quiet);
        }
      }
      report.expect("every harness, in every broker state, got §1.8's status and code", ok === combos, `${ok}/${combos}`);
      report.observe("q.broker_states", `${ok}/${combos}`);
      report.observe("q.own_sign_in", 0);
    });

    await step(ctx, "q.upstream_not_eligible", { needs: PLAN_RUN, macOnly: true }, async () => {
      await freshSignIn(ctx);
      const x = await scriptedSession(ctx, { harness: piKept, plan: true, conversation: true, prompt: "Say hello." });
      await until("turn 1", 120_000, async () => (await eventsOf(ctx, x.session)).some((e) => JSON.stringify(e).includes('"type":"result"')));
      const r = await caseTurn(ctx, x, [{ kind: "status", status: 403, code: "subscription_sharing_user_not_eligible" }]);
      report.expect("a 403 user_not_eligible sets the broker to not_eligible", /not_eligible/.test(String(r.failure?.kind)) && loginRow(ctx)?.status !== "ok", JSON.stringify(r.failure));
      await untilOffers(ctx, k, "not_eligible", 30_000).catch(() => {});
      const follow = k.every((h) => offers(ctx, k)[h]?.state === "not_eligible");
      await cliAsync(ctx, ["logins", "chatgpt", "sign-out"]);
      const back = await freshSignIn(ctx);
      await untilOffers(ctx, k, "signed_in", 30_000).catch(() => {});
      report.expect("the offers followed, and a sign-out and sign-in restore it", follow && back.result === 0 && k.every((h) => offers(ctx, k)[h]?.state === "signed_in"));
      report.observe("q.upstream_not_eligible", "state_set");
    });

    await step(ctx, "q.caps", { needs: PLAN_RUN, macOnly: true }, async () => {
      // Each cap on its own node start: the turn cap's three turns would spend the hour cap's five calls.
      await restartNode(stack, { plan: { caps: { max_calls_per_turn: Q_CAPS.max_calls_per_turn } } });
      await freshSignIn(ctx);
      const x = await scriptedSession(ctx, { harness: piKept, plan: true, conversation: true, prompt: "Say hello." });
      await until("turn 1", 120_000, async () => (await eventsOf(ctx, x.session)).some((e) => JSON.stringify(e).includes('"type":"result"')));
      const over = await caseTurn(ctx, x, [], shellPrompt("true", 4));
      report.expect("a session with max_calls_per_turn 3 fails call_cap turn on its fourth call", over.failure?.kind === "call_cap" && over.failure.scope === "turn", JSON.stringify(over.failure));
      const next = await caseTurn(ctx, x, [], "Say hello again.");
      report.expect("its next turn works", next.state === "idle" && !next.failure, JSON.stringify(next.failure));
      report.observe("q.turn_cap", over.failure?.kind === "call_cap" && next.state === "idle" ? "yes" : "no");

      await restartNode(stack, { plan: { caps: { max_calls_per_hour_node: Q_CAPS.max_calls_per_hour_node } } });
      await untilOffers(ctx, k, "signed_in");
      const y = await scriptedSession(ctx, { harness: piKept, plan: true, conversation: true, prompt: shellPrompt("true", 2) });
      await until("the hour-cap session's turn 1", 120_000, async () => (await eventsOf(ctx, y.session)).some((e) => JSON.stringify(e).includes('"type":"result"')));
      await caseTurn(ctx, y, [], shellPrompt("true", 1));
      const hour = await caseTurn(ctx, y, [], "Say hello once more.");
      report.expect("a node with max_calls_per_hour_node 5 fails the sixth call call_cap hour with a time", hour.failure?.kind === "call_cap" && hour.failure.scope === "hour" && !!hour.failure.until, JSON.stringify(hour.failure));
      report.observe("q.hour_cap", hour.failure?.scope === "hour" ? "yes" : "no");
    });

    await step(ctx, "q.outside_turn", { needs: PLAN_RUN, macOnly: true }, async () => {
      await restartNode(stack, { plan: {} });
      await freshSignIn(ctx);
      const x = await scriptedSession(ctx, { harness: piKept, plan: true, conversation: true, script: "true" });
      await untilSessionEnds(ctx, x.session).catch(() => {});
      await sleep((PLAN_DATA.after_turn_grace_s + 1) * 1000);
      const r = await asSession(ctx, x.session, "/openai/v1/responses", { body: planBody() });
      report.expect("a plan call with the session's token after its turn gets 403 plan_outside_turn", r.status === 403 && /plan_outside_turn/.test(r.body), `${r.status} ${r.body.slice(0, 80)}`);
      report.observe("q.outside_turn", "refused");
    });
  },
};
