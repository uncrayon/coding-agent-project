// What a scenario reads from outside the product (docs/M5.2-PLAN.md §6): events from the control plane's API,
// the fakes' records, `login.sqlite`'s row without its token, `ps` rows with start times, and the env-capture
// leaf's output. Values read here are compared in memory; names and counts are what a run prints.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { api } from "./m52-stack.mjs";
import { until } from "./m52-steps.mjs";

export const PLAN_FULL = ["L1a", "B1b", "U0-A"];
export const PLAN_RUN = [...PLAN_FULL, "B2b", "S2d", "harness_trees", "S1a"];

export const ulidOf = (session) => session.slice(session.indexOf(":") + 1);

/** Every JSON object inside `value` that `pred` accepts. */
export function walk(value, pred, out = []) {
  if (Array.isArray(value)) for (const v of value) walk(v, pred, out);
  else if (value && typeof value === "object") {
    if (pred(value)) out.push(value);
    for (const v of Object.values(value)) walk(v, pred, out);
  }
  return out;
}

/** A session's events as parsed objects, in order. */
export async function eventsOf(ctx, session) {
  const all = [];
  for (let after = 0; ; ) {
    const { status, body } = await api(ctx.stack, ctx.cookie, `/api/sessions/${ulidOf(session)}/events?after=${after}&limit=1000`);
    if (status !== 200) throw new Error(`events answered ${status}`);
    all.push(...body.events);
    if (!body.events.length || body.events.at(-1).seq >= body.last_seq) return all;
    after = body.events.at(-1).seq;
  }
}

export const modelCalls = (events) => walk(events, (o) => typeof o.call_id === "string" && "provider" in o && "outcome" in o);
export const loginFailures = (events) => walk(events, (o) => o.login && typeof o.login === "object").map((o) => o.login);

export async function summaryOf(ctx, session) {
  const list = (await api(ctx.stack, ctx.cookie, "/api/sessions")).body ?? [];
  return list.find((x) => x.session === session) ?? null;
}

const ENDED = ["idle", "done", "failed", "cancelled"];

/** A follow-up message of a conversation. Resolves once the session is idle or ended with its new events. */
export async function sendTurn(ctx, session, text, { ms = 120_000 } = {}) {
  const before = (await eventsOf(ctx, session)).at(-1)?.seq ?? 0;
  const accepted = await api(ctx.stack, ctx.cookie, `/api/sessions/${ulidOf(session)}/messages`, { client_request_id: `e2e-${randomBytes(6).toString("hex")}`, text });
  if (accepted.status !== 200) return { accepted };
  const ended = await until(`${session} to finish the turn`, ms, async () => {
    const s = await summaryOf(ctx, session);
    if (!s || !ENDED.includes(s.state)) return null;
    const events = (await eventsOf(ctx, session)).filter((e) => e.seq > before);
    const turnEnded = events.some((e) => e.type === "status" && ENDED.includes(e.payload?.state));
    return turnEnded ? { summary: s, events } : null;
  }, 1000);
  return { accepted, ...ended };
}

/** Requests the fake OpenAI saw on the plan route: every `/v1/responses` outside the keyed providers' prefixes. */
export const planRequests = (stack) => stack.openai.requests.filter((q) => q.route === "responses" && !/^\/(deepseek|openrouter)$/.test(q.prefix ?? ""));

export const tokenRecords = (stack, grant) => stack.oauth.records.filter((r) => r.endpoint === "token" && (grant ? r.grant_type === grant : true));
export const revocations = (stack) => stack.oauth.records.filter((r) => r.endpoint === "revoke");

/** `login.sqlite`'s `chatgpt_login` row, read-only, with presence flags where the token would be. */
export function loginRow(ctx) {
  const file = join(ctx.stack.dirs.data, "login.sqlite");
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const columns = db.prepare("PRAGMA table_info(chatgpt_login)").all().map((c) => c.name);
    const row = db.prepare("SELECT status, pending_sign_out, storage, generation, refresh IS NOT NULL AS has_refresh, account IS NOT NULL AS has_account, refresh_in_flight IS NOT NULL AS in_flight FROM chatgpt_login WHERE id = 1").get();
    return row ? { columns, ...row } : { columns, empty: true };
  } finally {
    db.close();
  }
}

/** `ps` rows of the node's descendants: pid, start time and argv. */
export function descendants(ctx) {
  const rows = spawnSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,lstart=,command="], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/.exec(l);
    return m ? { pid: Number(m[1]), ppid: Number(m[2]), lstart: m[3], command: m[4] } : null;
  }).filter(Boolean);
  const root = ctx.stack.node.proc.pid;
  const keep = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of rows) {
      if (keep.has(r.ppid) && !keep.has(r.pid)) {
        keep.add(r.pid);
        grew = true;
      }
    }
  }
  return rows.filter((r) => keep.has(r.pid) && r.pid !== root);
}

/** The env-capture leaf's output for a session (NUL-separated pairs), held in memory. */
export function capturedEnv(ctx, session) {
  const file = join(ctx.stack.dirs.envcap, `${ulidOf(session)}.env`);
  return existsSync(file) ? readFileSync(file, "latin1") : "";
}

const VOLATILE = /(sessions?|history|logs?|cache|tmp|state)[/.]|\.(jsonl|sqlite|lock|log)/i;

/** The hashes of every file under a session home, by path inside the home; `filter` skips the files a harness rewrites every turn. */
export function homeHashes(ctx, session, filter = VOLATILE) {
  const dir = join(ctx.stack.dirs.work, "homes", ulidOf(session));
  const out = {};
  const visit = (d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) visit(p);
      else if (e.isFile() && !filter?.test(p.slice(dir.length))) out[p.slice(dir.length)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  visit(dir);
  return out;
}

/** Minted fake tokens of `kind` the fake would still accept as a bearer. */
export const currentAccess = (stack) => stack.minted.filter((m) => m.kind === "access" && stack.oauth.isAccessToken(m.value));

/** The three sources of §6's env check for one session: the leaf's capture, the agent's own `env` output (its events), and `ps` argv. */
export const envSources = async (ctx, session, eventsText) => ({ captured: capturedEnv(ctx, session), agent: await eventsText(ctx, session), argv: descendants(ctx).map((r) => r.command).join("\n") });

/** Which of `values` appear in any of the sources' text. */
export const foundIn = (sources, values) => values.filter((v) => Object.values(sources).some((t) => t.includes(v)));
