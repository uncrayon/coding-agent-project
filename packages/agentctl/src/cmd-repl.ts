// status, replicate, promote, migrate, digest and wipe (docs/M4-PLAN.md §1.5).
import { device, secretCall, sleep, type Reply } from "./client.ts";

const fail = (what: string, r: Reply): never => {
  throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body)}`);
};

export async function status(state: string, cp: string, objects: boolean): Promise<unknown> {
  const call = device(state, cp);
  const s = await call("/api/replication");
  if (s.status !== 200) fail("status", s);
  if (!objects) return s.body;
  const o = await call("/api/replication/objects");
  if (o.status !== 200) fail("objects", o);
  return { ...s.body, object_states: o.body };
}

/**
 * Every deployment within `slack` entries of the primary, as the primary reports it. Progress is
 * reported at most once a second, so under a steady write load the reported lag is rarely exactly
 * 0; `replicate` waits for the catch-up (`CAUGHT_UP` entries), a hand-off drains to 0 itself.
 */
export async function waitLagZero(state: string, cp: string, ms = 120_000, slack = 0): Promise<any> {
  const call = device(state, cp);
  const end = Date.now() + ms;
  for (;;) {
    const s = await call("/api/replication");
    if (s.status === 200 && s.body.deployments.length > 1 && s.body.deployments.every((d: { lag_entries: number; last_error: string | null }) => d.lag_entries <= slack && !d.last_error)) return s.body;
    if (Date.now() > end) throw new Error(`lag did not reach ${slack} in ${ms} ms: ${JSON.stringify(s.body?.deployments ?? s.body)}`);
    await sleep(500);
  }
}

export const CAUGHT_UP = 16;

export async function replicate(state: string, from: string, to: string, sync: boolean | null): Promise<any> {
  const r = await device(state, from)("/api/replication/deployments", { url: to, sync, client_request_id: `agentctl-${Date.now()}` });
  if (r.status !== 200) fail("replicate", r);
  const caught = await waitLagZero(state, from, 120_000, CAUGHT_UP);
  const s = await waitLagZero(state, from, 15_000, 0).catch(() => caught);
  return { ...r.body, lag: Math.max(...s.deployments.map((d: { lag_entries: number }) => d.lag_entries)), status: s };
}

export async function promote(state: string, cp: string, to: string, force: boolean, acknowledgeLag: number | null): Promise<any> {
  const call = device(state, cp);
  if (force) {
    if (acknowledgeLag === null) throw new Error("--force needs --acknowledge-lag <n> (force.lag_entries from status)");
    const r = await call("/api/replication/force", { client_request_id: `agentctl-${Date.now()}`, acknowledge_lag: acknowledgeLag });
    if (r.status !== 200) fail("force", r);
    return r.body;
  }
  const t0 = Date.now();
  const r = await call("/api/replication/handoff", { to, client_request_id: `agentctl-${Date.now()}` });
  if (r.status !== 200) fail("handoff", r);
  for (;;) {
    const s = await call("/api/replication");
    if (s.status === 200 && s.body.primary?.cp === to && s.body.self.role === "replica") return { to, ms: Date.now() - t0, phases: s.body.last_handoff?.phases ?? null };
    if (Date.now() - t0 > 120_000) throw new Error(`hand-off to ${to} did not finish: ${JSON.stringify(s.body)}`);
    await sleep(250);
  }
}

/** replicate --sync, wait for lag 0, then hand off; `handoff_ms` runs from the request until status names the new primary. */
export async function migrate(state: string, from: string, to: string): Promise<any> {
  const rep = await replicate(state, from, to, true);
  const cp = rep.deployment.cp as string;
  const moved = await promote(state, from, cp, false, null);
  return { to: cp, objects: rep.objects, handoff_ms: moved.ms, phases: moved.phases };
}

/** DigestReply per registered object, read with the replication secret. */
export async function digest(cp: string, secret: string, only: string | null): Promise<{ name: string; class: string; reply: any }[]> {
  const call = secretCall(cp, secret);
  const list = await call("/repl/UserDO/user%3Adefault/objects");
  if (list.status !== 200) fail("objects", list);
  const out = [];
  for (const o of list.body as { name: string; class: string }[]) {
    if (only && o.name !== only) continue;
    const r = await call(`/repl/${o.class}/${encodeURIComponent(o.name)}/digest`);
    if (r.status !== 200) fail(`digest ${o.name}`, r);
    out.push({ name: o.name, class: o.class, reply: r.body });
  }
  return out;
}

/** Steps `/admin/wipe` until every registered object and UserDO are gone. */
export async function wipe(cp: string, secret: string): Promise<{ wiped: number }> {
  const call = secretCall(cp, secret);
  let wiped = 0;
  for (let i = 0, errors = 0; i < 1000; i++) {
    const r = await call("/admin/wipe");
    // A wiped object resets itself shortly after; a request that meets the reset fails once (5xx).
    if (r.status >= 500 && ++errors <= 5) {
      await sleep(3000);
      continue;
    }
    if (r.status !== 200) fail("wipe", r);
    wiped += r.body.wiped as number;
    if (r.body.done) return { wiped: wiped + 1 };
  }
  throw new Error("wipe did not finish");
}
