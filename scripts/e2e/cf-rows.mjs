// Durable Object rows written on Cloudflare, measured from the GraphQL Analytics API
// (`durableObjectsPeriodicGroups`, one group per minute and namespace). It only reads: no Durable
// Object is touched. The API token is CLOUDFLARE_API_TOKEN, or with none set the cloud session
// proxy's (CLAUDE.md); the account id comes from CLOUDFLARE_ACCOUNT_ID or `GET /accounts`.
//
//   node scripts/e2e/cf-rows.mjs --since <ISO> --until <ISO> [--last-write <ISO>] [--script alethio-dev] [--settle-s 0]
//   node scripts/e2e/cf-rows.mjs --today
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";

const API = "https://api.cloudflare.com/client/v4";
/** Workers Free: Durable Object rows written per UTC day (docs/M4-P0.md row 14). */
export const FREE_ROWS_PER_DAY = 100_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const minute = (t) => `${new Date(t).toISOString().slice(0, 16)}:00Z`;

/** A curl config line: a double-quoted value with `\\` and `"` escaped. */
const curlOpt = (name, value) => `${name} = "${value.replace(/[\\"]/g, "\\$&")}"\n`;

/**
 * curl's config for one call, read from stdin so the token is never in argv: the Authorization
 * header when CLOUDFLARE_API_TOKEN holds a real token, and the body.
 */
export function curlConfig(body, token = process.env.CLOUDFLARE_API_TOKEN) {
  return (token && token !== "proxy-injected" ? curlOpt("header", `Authorization: Bearer ${token}`) : "") + (body ? curlOpt("data-binary", JSON.stringify(body)) : "");
}

/** One API call; Cloudflare's "please wait" (code 971), counted over 5 minutes, is retried for up to 6. */
async function cf(path, body) {
  for (let i = 0; ; i++) {
    const r = spawnSync("curl", ["-sS", "--max-time", "60", "-X", body ? "POST" : "GET", `${API}${path}`, "-H", "content-type: application/json", "-K", "-"], { input: curlConfig(body), encoding: "utf8" });
    let v;
    try {
      v = JSON.parse(r.stdout);
    } catch {
      throw new Error(`${path}: ${(r.stdout || r.stderr).slice(0, 200)}`);
    }
    if (!(v.errors ?? []).some((e) => e.code === 971) || i >= 12) return v;
    await sleep(30_000);
  }
}

let accountId = process.env.CLOUDFLARE_ACCOUNT_ID || null;
async function account() {
  accountId ??= (await cf("/accounts")).result?.[0]?.id ?? null;
  if (!accountId) throw new Error("no Cloudflare account visible to the token");
  return accountId;
}

/** The Durable Object namespace ids of `script`. */
export async function namespacesOf(script) {
  const r = await cf(`/accounts/${await account()}/workers/durable_objects/namespaces`);
  if (!r.success) throw new Error(`namespaces: ${JSON.stringify(r.errors).slice(0, 200)}`);
  return r.result.filter((n) => n.script === script).map((n) => n.id);
}

let polls = 0;
/**
 * Rows written in [since, until] (whole minutes), for `namespaces` or the whole account. Each call
 * asks a query of its own (alias and limit): GraphQL analytics answered a repeat of the same query
 * with the result it gave minutes before, without the minutes reported since, for about 25 minutes.
 */
export async function rowsWritten({ since, until, namespaces = null, post = (body) => cf("/graphql", body), accountTag = null }) {
  const n = ++polls;
  const alias = `rows${n}`;
  const limit = 10_000 - (n % 1000);
  const filter = { datetimeMinute_geq: minute(since), datetimeMinute_leq: minute(until), ...(namespaces ? { namespaceId_in: namespaces } : {}) };
  const query = `query($a: string!, $f: AccountDurableObjectsPeriodicGroupsFilter_InputObject!) { viewer { accounts(filter: { accountTag: $a }) { ${alias}: durableObjectsPeriodicGroups(limit: ${limit}, filter: $f) { dimensions { datetimeMinute } sum { rowsWritten } } } } }`;
  const r = await post({ query, variables: { a: accountTag ?? (await account()), f: filter } });
  if (r.errors?.length) throw new Error(`graphql: ${JSON.stringify(r.errors).slice(0, 300)}`);
  const groups = r.data.viewer.accounts[0]?.[alias] ?? [];
  if (groups.length >= limit) throw new Error(`graphql: ${groups.length} groups, the limit: the count would be short`);
  const minutes = {};
  for (const g of groups) minutes[g.dimensions.datetimeMinute] = (minutes[g.dimensions.datetimeMinute] ?? 0) + g.sum.rowsWritten;
  return { rows: groups.reduce((n, g) => n + g.sum.rowsWritten, 0), last: Object.keys(minutes).sort().at(-1) ?? null, minutes };
}

/**
 * Rows per scenario: each minute's rows go to the window (`{ name, since, until }`, in run order)
 * that holds the minute's middle; minutes before the first window are `setup`, after the last `z`,
 * and between windows `other`. Accurate to the minute at each boundary.
 */
export function byWindow(minutes, windows) {
  const out = {};
  const first = windows.length ? Date.parse(windows[0].since) : Infinity;
  const last = windows.length ? Date.parse(windows.at(-1).until) : -Infinity;
  for (const [m, rows] of Object.entries(minutes)) {
    const mid = Date.parse(m) + 30_000;
    const w = windows.find((x) => Date.parse(x.since) <= mid && mid < Date.parse(x.until));
    const name = w ? w.name : mid < first ? "setup" : mid >= last ? "z" : "other";
    out[name] = (out[name] ?? 0) + rows;
  }
  return out;
}

/**
 * The account's Workers plan: "paid" with an active Workers Paid subscription, else "free".
 * `ALETHIO_CF_PLAN=free|paid` decides instead; a token that cannot read subscriptions reads as free.
 */
export async function workersPlan(env = process.env, subscriptions = async () => cf(`/accounts/${await account()}/subscriptions`)) {
  if (env.ALETHIO_CF_PLAN === "free" || env.ALETHIO_CF_PLAN === "paid") return { plan: env.ALETHIO_CF_PLAN, source: "ALETHIO_CF_PLAN" };
  const r = await subscriptions().catch((e) => ({ success: false, errors: [String(e.message ?? e)] }));
  if (!r.success) return { plan: "free", source: `subscriptions unreadable (${JSON.stringify(r.errors).slice(0, 120)}), so the free tier's cap applies` };
  const paid = r.result.some((x) => x.rate_plan?.id === "workers_paid" && !/cancel|expire|fail/i.test(String(x.state ?? "")));
  return { plan: paid ? "paid" : "free", source: "subscriptions" };
}

/** Rows a UTC day allows: the free tier's cap, or none on Workers Paid (billed per million rows). */
export const dailyRowCap = (plan) => (plan === "paid" ? null : FREE_ROWS_PER_DAY);

/**
 * The rows `script` wrote in [since, until]. Analytics trail the writes by minutes, so it polls
 * until the minute of `lastWrite` (when the run's last write started, its wipe; null when unknown)
 * has a group and the total holds across two polls, for at most `settleMs`; `settled` false means
 * the number may still grow. `changes` lists each poll that saw a new total or last minute, as
 * `[seconds waited, rows, last minute]`.
 */
export async function measure({ script, since, until, lastWrite = until, settleMs = 360_000, everyMs = 30_000, query = null }) {
  const namespaces = query ? null : await namespacesOf(script);
  query ??= (args) => rowsWritten(args);
  const start = Date.now();
  const changes = [];
  let prev = null;
  for (;;) {
    const r = await query({ since, until, namespaces });
    const waited_s = Math.round((Date.now() - start) / 1000);
    if (!prev || r.rows !== prev.rows || r.last !== prev.last) changes.push([waited_s, r.rows, r.last]);
    if (prev && r.rows === prev.rows && (lastWrite === null || (r.last && r.last >= minute(lastWrite)))) return { ...r, settled: true, waited_s, changes };
    if (Date.now() - start >= settleMs) return { ...r, settled: false, waited_s, changes };
    prev = r;
    await sleep(everyMs);
  }
}

/**
 * z.cf_row_budget: over the budget fails even while analytics catch up; under it passes only once
 * settled. A count still unsettled at the end of `measure`'s bounded wait fails: no number to pass on.
 */
export function budgetVerdict({ rows, settled }, budget) {
  return rows <= budget && settled ? "ok" : "fail";
}

/** Account-wide rows written since 00:00 UTC, when the free-tier day starts. */
export async function rowsToday(now = Date.now()) {
  return (await rowsWritten({ since: `${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`, until: now })).rows;
}

if (import.meta.main) {
  const { values: o } = parseArgs({ options: { since: { type: "string" }, until: { type: "string" }, script: { type: "string", default: "alethio-dev" }, "last-write": { type: "string" }, "settle-s": { type: "string", default: "0" }, budget: { type: "string" }, today: { type: "boolean" } } });
  if (o.today) {
    const p = await workersPlan();
    const cap = dailyRowCap(p.plan);
    console.log(`ROWS today ${await rowsToday()}${cap ? ` of ${cap}` : ", no daily cap"} (account, GraphQL; plan ${p.plan} from ${p.source})`);
  }
  else {
    const m = await measure({ script: o.script, since: o.since, until: o.until, lastWrite: o["last-write"] ?? o.until, settleMs: Number(o["settle-s"]) * 1000 });
    console.log(`ROWS ${o.script} ${o.since}..${o.until} ${m.rows} (last minute ${m.last}, ${m.settled ? "settled" : "not settled"} after ${m.waited_s} s)${o.budget ? ` budget ${o.budget}: ${budgetVerdict(m, Number(o.budget))}` : ""}`);
  }
}
