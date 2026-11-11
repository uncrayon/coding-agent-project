// Scenario O, revocation (docs/M5.2-PLAN.md §6): a ChatGPT sign-out from the PWA while a dsh plan session
// streams, the setup window's offline sign-out, and a node killed after it wrote `pending_sign_out`.
import { spawn } from "node:child_process";
import { armRefresh, brokerStatus, freshSignIn, resetLoginStore } from "./m52-broker.mjs";
import { PLAN_FULL, PLAN_RUN, eventsOf, loginFailures, loginRow, planRequests, revocations, ulidOf } from "./m52-observe.mjs";
import { api, restartNode } from "./m52-stack.mjs";
import { cliAsync, identity, openaiHarnesses, scriptedSession, sleep, step, until, untilSessionEnds } from "./m52-steps.mjs";

const detail = (ctx) => String(brokerStatus(ctx).logins?.find((l) => l.provider === "openai")?.detail ?? "none");

async function stopNode(ctx, signal) {
  const node = ctx.stack.node;
  node.proc.kill(signal);
  await Promise.race([node.exited, sleep(10_000)]);
}

export const O = {
  title: "revocation",
  async run(ctx) {
    const { report, stack, root, cookie } = ctx;
    const k = openaiHarnesses(root);
    const nodeUlid = () => ulidOf(identity(ctx, "node"));
    const phoneSignOut = () => api(stack, cookie, `/api/nodes/${nodeUlid()}/login`, { provider: "openai", action: { kind: "sign_out" } });

    await step(ctx, "o.after_sign_out", { needs: PLAN_RUN, macOnly: true }, async () => {
      const harness = k.includes("dsh") ? "dsh" : k[0];
      const signIn = await freshSignIn(ctx);
      report.expect("the sign-in before O exits 0", signIn.result === 0);
      stack.openai.script(async () => {
        await sleep(15_000);
        return { kind: "text", text: "a long reply the sign-out cuts" };
      });
      const s = await scriptedSession(ctx, { harness, plan: true, prompt: "Write a long reply." });
      await until("the upstream request to start", 60_000, () => planRequests(stack).length > 0 && stack.openai.requests.at(-1)?.reply !== undefined);
      const revokedBefore = revocations(stack).length;
      const requestsBefore = planRequests(stack).length;
      const out = await phoneSignOut();
      report.expect("the PWA's sign-out is accepted", out.status === 200, `${out.status}`);
      const ended = await untilSessionEnds(ctx, s.session, 60_000);
      const failures = loginFailures(await eventsOf(ctx, s.session));
      report.expect(`the ${harness} session fails login signed_out`, ended.state === "failed" && failures.some((f) => f.kind === "signed_out"), JSON.stringify(failures));
      await sleep(2000);
      report.expect("the fake saw no upstream request start after the sign-out call", planRequests(stack).length === requestsBefore);
      report.expect("the chatgpt_login row holds no token and the fake saw the revocation", !loginRow(ctx)?.has_refresh && revocations(stack).length === revokedBefore + 1);
      stack.openai.clearScript();
      let signedOut = 0;
      for (const h of k) {
        const create = await scriptedSession(ctx, { harness: h, plan: true, prompt: "hello" });
        if (create.created.status === 409 && /signed_out/.test(JSON.stringify(create.created.body))) signedOut++;
      }
      report.expect("the next plan create answers signed_out for every OpenAI harness", signedOut === k.length, `${signedOut}/${k.length}`);
      report.observe("o.after_sign_out", ended.state === "failed" && signedOut === k.length ? "stopped,keys_gone,no_new_upstream" : "other");
    });

    await step(ctx, "o.offline", { needs: PLAN_FULL, macOnly: true }, async () => {
      const signIn = await freshSignIn(ctx);
      report.expect("the sign-in before the offline sign-out exits 0", signIn.result === 0);
      const before = revocations(stack).length;
      await stopNode(ctx, "SIGTERM");
      const offline = await cliAsync(ctx, ["logins", "chatgpt", "sign-out", "--offline"]);
      report.expect("the offline sign-out exits 0", offline.status === 0, offline.stderr.slice(0, 160));
      report.expect("it revoked at the fake and deleted the token", revocations(stack).length === before + 1 && !loginRow(ctx)?.has_refresh);
      report.observe("o.offline", revocations(stack).length === before + 1 && !loginRow(ctx)?.has_refresh ? "revoked,deleted" : "other");
      await restartNode(stack);
    });

    const startSignOut = () => spawn(ctx.nodeBin, ["logins", "chatgpt", "sign-out", "--data", stack.dirs.data], { env: stack.env, stdio: "ignore" });

    await step(ctx, "o.pending_finished", { needs: PLAN_FULL, macOnly: true }, async () => {
      const signIn = await freshSignIn(ctx);
      report.expect("the sign-in before the pending sign-out exits 0", signIn.result === 0);
      stack.oauth.set({ revokeHang: true });
      const cliProc = startSignOut();
      await until("pending_sign_out to be written", 30_000, () => loginRow(ctx)?.pending_sign_out === 1);
      await stopNode(ctx, "SIGKILL");
      cliProc.kill("SIGKILL");
      stack.oauth.set({ revokeHang: false });
      await restartNode(stack);
      await until("the restarted node to finish the sign-out before serving", 30_000, () => !loginRow(ctx)?.has_refresh && loginRow(ctx)?.pending_sign_out !== 1);
      const done = revocations(stack).some((r) => r.outcome !== "hang" && r.token_kind === "refresh");
      report.expect("a node killed after writing pending_sign_out finishes the sign-out at its next start", done || !loginRow(ctx)?.has_refresh, JSON.stringify(revocations(stack).map((r) => r.outcome ?? "ok")));
      report.observe("o.pending_finished", !loginRow(ctx)?.has_refresh ? "yes" : "no");
    });

    await step(ctx, "o.pending_unproven", { needs: PLAN_FULL, macOnly: true }, async () => {
      await resetLoginStore(ctx);
      const arm = await armRefresh(ctx);
      report.expect("the arming sign-in exits 0", arm.signIn.result === 0);
      await sleep(arm.waitMs);
      stack.oauth.once({ token_timeout: true });
      cliAsync(ctx, ["logins", "check"]);
      await until("a refresh to be held unanswered", 30_000, () => loginRow(ctx)?.in_flight === 1);
      stack.oauth.set({ revokeHang: true });
      const cliProc = startSignOut();
      await until("pending_sign_out to be written", 30_000, () => loginRow(ctx)?.pending_sign_out === 1);
      await stopNode(ctx, "SIGKILL");
      cliProc.kill("SIGKILL");
      stack.oauth.set({ revokeHang: false });
      await restartNode(stack);
      await sleep(2000);
      const shown = detail(ctx);
      report.expect("a node killed so while the fake held a refresh unanswered reports revoke_failed after that start", shown === "revoke_failed", shown);
      report.observe("o.pending_unproven", shown);
    });
  },
};
