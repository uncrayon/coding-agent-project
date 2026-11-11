// P0-A rows 9, 10, 11, 12, 18 and 19 (fake part): the real harnesses against fake-openai.mjs in
// record mode. Every result is names, counts and short fixed texts.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CASES, DOCUMENTED_DROP_TOOL_TYPES, DOCUMENTED_STRIP, PLAN_HEADERS, TRANSPORT_HEADERS } from "../../e2e/fake-openai.mjs";
import { DSH_PROVIDER, HARNESSES, runSession } from "./harnesses.mjs";

/** §1.8's `strip` adds these to OpenAI's documented list. */
export const STRIP_EXTRA = ["client_metadata", "service_tier", "prompt_cache_options"];
export const PLAN_MODEL = "gpt-5.5";
const ts = (r) => Date.parse(r.at);
const uniq = (xs) => [...new Set(xs.filter((x) => x !== null && x !== undefined))].sort();

const forPrefix = (fake, prefix) => fake.requests.filter((r) => r.prefix === prefix);

/** Splits a session's requests into its turns and the gaps after them (`after_turn`). */
export function byTurn(requests, turns) {
  const inTurn = turns.map(() => []);
  const after = [];
  for (const r of requests) {
    const t = ts(r);
    const i = turns.findIndex((x) => t >= x.started && t <= x.ended);
    if (i >= 0) inTurn[i].push(r);
    else after.push(r);
  }
  return { inTurn, after };
}

/** Row 9's union of names over a list of requests. */
export function unionShape(requests) {
  const posts = requests.filter((r) => r.route === "responses" && r.method === "POST");
  const all = (f) => uniq(posts.flatMap(f));
  return {
    requests: posts.length,
    keys: all((r) => r.keys ?? []),
    input_items: all((r) => (r.input ?? []).map((i) => `${i.type}${i.role ? `:${i.role}` : ""}`)),
    reasoning_keys: all((r) => r.reasoning_keys ?? []),
    text_keys: all((r) => r.text_keys ?? []),
    include: all((r) => (Array.isArray(r.include) ? r.include : [])),
    stream_options_keys: all((r) => r.stream_options_keys ?? []),
    tool_types: all((r) => r.tools ?? []),
    tool_choice: all((r) => [r.tool_choice]),
    parallel_tool_calls: all((r) => [r.parallel_tool_calls === null ? null : String(r.parallel_tool_calls)]),
    client_metadata_keys: all((r) => r.client_metadata_keys ?? []),
    headers: all((r) => r.headers ?? []),
    stream_values: all((r) => [String(r.stream)]),
    store_values: all((r) => [String(r.store)]),
    previous_response_id: posts.some((r) => r.previous_response_id),
    models: all((r) => [r.model]),
  };
}

/** What row 9 feeds into U0-A's lists, from one harness's union. */
export function row9Lists(u) {
  const strip = u.keys.filter((k) => DOCUMENTED_STRIP.includes(k) || STRIP_EXTRA.includes(k));
  const dropTools = u.tool_types.filter((t) => DOCUMENTED_DROP_TOOL_TYPES.includes(t));
  const forL3 = u.keys.filter((k) => !strip.includes(k));
  const headersOut = u.headers.filter((h) => !PLAN_HEADERS.includes(h) && !TRANSPORT_HEADERS.includes(h));
  const stop = [];
  if (u.stream_values.some((v) => v !== "true")) stop.push("stream_not_true");
  if (u.previous_response_id) stop.push("previous_response_id");
  return { strip, drop_tool_types: dropTools, sent_to_l3: forL3, headers_dropped_by_allowlist: headersOut, other_tool_types: u.tool_types.filter((t) => !dropTools.includes(t)), stop };
}

/** Row 10 on the second turn's first request. */
export function row10Replay(req) {
  if (!req) return { outcome: "unexercised" };
  const items = req.input ?? [];
  const reasoning = items.filter((i) => i.type === "reasoning");
  const refs = items.filter((i) => i.type === "item_reference");
  const idOnly = reasoning.filter((i) => i.has_id && !i.encrypted);
  const detail = { reasoning_items: reasoning.length, encrypted: reasoning.filter((i) => i.encrypted).length, id_only: idOnly.length, item_references: refs.length, reasoning_item_keys: uniq(reasoning.flatMap((i) => i.keys ?? [])), include: req.include };
  if (refs.length || idOnly.length) return { outcome: "references_stored", ...detail };
  if (reasoning.length) return { outcome: "replays_content", ...detail };
  return { outcome: "no_reasoning_items", ...detail };
}

export const TRAIL_TURNS = ["Say hi. [[fake:plain]]", "Run one command. [[fake:tool]]", "Second turn. [[fake:plain]]", "A long turn. [[fake:big_usage]]", "After the long turn. [[fake:plain]]"];
export const CODEX_COMPACT = ["model_auto_compact_token_limit = 100000"];

/** Rows 9, 10 and 19 share one session per harness. */
export async function trailSessions(fake, dir, dshPatchAt) {
  const out = {};
  await Promise.all(
    HARNESSES.map(async (h) => {
      const prefix = `/h/${h}-trail`;
      const d = join(dir, `trail-${h}`);
      mkdirSync(d, { recursive: true });
      const s = await runSession(h, { dir: d, model: PLAN_MODEL, baseUrl: `${fake.url}${prefix}/v1`, turns: TRAIL_TURNS, turnTimeoutMs: 120_000, dshPatchAt, codexExtra: CODEX_COMPACT, gapMs: 5000 });
      const reqs = forPrefix(fake, prefix);
      out[h] = { session: s, requests: reqs, ...byTurn(reqs, s.turns) };
    }),
  );
  return out;
}

export function row9(trail) {
  const per = {};
  for (const h of HARNESSES) {
    const t = trail[h];
    const u = unionShape(t.inTurn.slice(0, 3).flat());
    const main = (i) => (t.inTurn[i] ?? []).filter((r) => r.method === "POST" && r.model === PLAN_MODEL).length;
    per[h] = { turns: t.session.turns.slice(0, 3).map((x) => x.stop), tool_and_second_turn_calls: main(1) + main(2), union: u, ...row9Lists(u) };
  }
  const stops = HARNESSES.flatMap((h) => per[h].stop.map((s) => `${h}:${s}`));
  const ran = HARNESSES.every((h) => per[h].union.requests >= 3 && per[h].turns.every((s) => s === "end_turn"));
  return { outcome: stops.length ? `stop ${stops.join(",")}` : ran ? "recorded" : "incomplete", per, data: { strip: uniq(HARNESSES.flatMap((h) => per[h].strip)), drop_tool_types: uniq(HARNESSES.flatMap((h) => per[h].drop_tool_types)) } };
}

export function row10(trail) {
  const per = {};
  for (const h of HARNESSES) per[h] = row10Replay(trail[h].inTurn[2]?.find((r) => (r.tools ?? []).length > 0) ?? trail[h].inTurn[2]?.[0]);
  const stops = HARNESSES.filter((h) => per[h].outcome === "references_stored");
  return { outcome: stops.length ? `stop references_stored ${stops.join(",")}` : "recorded", per };
}

/** Row 19's fake part: model ids named, calls between turns, Codex compaction, Codex's family metadata. */
export async function row19(fake, dir, trail) {
  const per = {};
  for (const h of HARNESSES) {
    const t = trail[h];
    const posts = t.requests.filter((r) => r.method === "POST");
    const helper = uniq(posts.filter((r) => r.model !== PLAN_MODEL).map((r) => r.model));
    const sizes = posts.map((r) => (r.input ?? []).length);
    const afterLong = t.inTurn[4] ?? [];
    const before = Math.max(0, ...t.inTurn.slice(0, 4).flat().map((r) => (r.input ?? []).length));
    per[h] = {
      models: uniq(posts.map((r) => r.model)),
      helper_models: helper,
      helper_calls: posts.filter((r) => r.model !== PLAN_MODEL).length,
      after_turn_calls: t.after.length,
      after_turn_delay_ms: t.after.map((r) => ts(r) - Math.max(0, ...t.session.turns.filter((x) => x.ended <= ts(r)).map((x) => x.ended))),
      after_turn_models: uniq(t.after.map((r) => r.model)),
      routes: uniq(t.requests.map((r) => `${r.method} ${r.route}`)),
      compaction: afterLong.some((r) => (r.input ?? []).length < before) || sizes.some((n, i) => i > 0 && n < sizes[i - 1] - 2) ? "observed" : "not_observed",
      turns: t.session.turns.map((x) => x.stop),
    };
  }
  const famRuns = {};
  for (const slug of ["gpt-6.1-sol", PLAN_MODEL, "alethio-unknown-slug"]) {
    const prefix = `/h/codex-family-${slug}`;
    const d = join(dir, `family-${slug}`);
    mkdirSync(d, { recursive: true });
    const s = await runSession("codex", { dir: d, model: slug, baseUrl: `${fake.url}${prefix}/v1`, turns: ["Say hi."], turnTimeoutMs: 60_000 });
    const r = forPrefix(fake, prefix).find((x) => x.method === "POST" && x.model === slug);
    famRuns[slug] = { stop: s.turns[0]?.stop ?? s.error, instructions_sha256: r?.instructions_sha256 ?? null, developer_sha256: r?.developer_sha256 ?? null, tools: r ? uniq(r.tools) : null, input_items: r ? uniq((r.input ?? []).map((i) => i.type)) : null, reasoning: r?.reasoning ?? null, keys: r?.keys ?? null };
  }
  const fallback = famRuns["alethio-unknown-slug"];
  const shape = (a) => JSON.stringify([a.instructions_sha256, a.developer_sha256, a.tools, a.reasoning, a.keys]);
  const family = Object.fromEntries(["gpt-6.1-sol", PLAN_MODEL].map((s) => [s, famRuns[s].keys && fallback.keys ? (shape(famRuns[s]) === shape(fallback) ? "fallback" : "bundled") : "unexercised"]));
  const codexCatalog = Object.values(family).every((v) => v === "bundled") ? "not_needed" : Object.values(family).some((v) => v === "fallback") ? "needed" : "unexercised";
  const lastAfter = Math.max(0, ...HARNESSES.flatMap((h) => per[h].after_turn_delay_ms));
  return { outcome: "recorded", per, codex_family: { runs: famRuns, family }, data: { helper_models: Object.fromEntries(HARNESSES.map((h) => [h, per[h].helper_models])), codex_catalog: codexCatalog, after_turn_grace_s: lastAfter ? Math.ceil(lastAfter / 1000) + 1 : 0 } };
}

/** Row 11: dsh's patch at path (a), then (b). */
export async function row11(fake, dir) {
  const tries = {};
  for (const at of ["a", "b"]) {
    const prefix = `/h/dsh11${at}/openai`;
    const d = join(dir, `row11-${at}`);
    mkdirSync(d, { recursive: true });
    const s = await runSession("dsh", { dir: d, model: PLAN_MODEL, baseUrl: `${fake.url}${prefix}/v1`, turns: ["Say hi."], turnTimeoutMs: 60_000, dshPatchAt: at });
    const reqs = forPrefix(fake, prefix);
    const listed = (s.config_options ?? []).find((c) => c.id === "model")?.values.includes(JSON.stringify([DSH_PROVIDER, PLAN_MODEL])) ?? false;
    const missingCred = /MISSING_CREDENTIAL/.test(`${s.stderr_tail} ${s.error ?? ""} ${s.turns.map((t) => `${t.error ?? ""} ${t.text_tail}`).join(" ")}`);
    const modelsReqs = reqs.filter((r) => r.route === "models");
    tries[at] = {
      listed,
      selected: s.config_set?.model ?? null,
      turn: s.turns[0]?.stop ?? s.error ?? null,
      reached_fake: reqs.some((r) => r.route === "responses"),
      missing_credential: missingCred,
      models_requests: modelsReqs.length,
      models_paths_ok: modelsReqs.every((r) => r.path === `${prefix}/v1/models`),
    };
    tries[at].works = tries[at].listed && tries[at].selected === "ok" && tries[at].reached_fake && !missingCred && tries[at].models_paths_ok && tries[at].turn === "end_turn";
  }
  const first = ["a", "b"].find((at) => tries[at].works) ?? null;
  return { outcome: first ? `path_${first}` : "stop neither_path_works", tries, data: { dsh_patch_path: first === "a" ? "<home>/.dsh/cordis.patch.yml" : first === "b" ? "$DSH_HOME/profiles/acp/cordis.patch.yml" : null } };
}

/** Row 18: a 20-step tool loop per harness, and the dev stack's own counts. */
export async function row18(fake, dir, trail) {
  const per = {};
  await Promise.all(
    HARNESSES.map(async (h) => {
      const prefix = `/h/${h}-loop`;
      const d = join(dir, `loop-${h}`);
      mkdirSync(d, { recursive: true });
      const s = await runSession(h, { dir: d, model: PLAN_MODEL, baseUrl: `${fake.url}${prefix}/v1`, turns: ["Run the commands one at a time. [[fake:tool=20]]"], turnTimeoutMs: 240_000 });
      const reqs = forPrefix(fake, prefix).filter((r) => r.method === "POST");
      per[h] = { stop: s.turns[0]?.stop ?? s.error, calls_in_turn: reqs.length, tool_calls_seen: s.turns[0]?.tool_calls ?? 0, max_inflight: Math.max(fake.maxInflight(prefix), fake.maxInflight(`/h/${h}-trail`)) };
    }),
  );
  const cp = controlPlaneCounts();
  const perTurn = Math.max(0, ...HARNESSES.map((h) => per[h].calls_in_turn), cp.max_calls_per_turn ?? 0);
  const inflight = Math.max(0, ...HARNESSES.map((h) => per[h].max_inflight));
  const hourly = Math.max(perTurn, cp.max_calls_per_hour ?? 0);
  return {
    outcome: "recorded",
    per,
    control_plane: cp,
    data: { "caps.max_calls_per_turn": Math.max(100, 3 * perTurn), "caps.max_inflight_per_session": inflight + 1, "caps.max_calls_per_hour_node": Math.max(300, 3 * hourly) },
    maxima: { per_turn: perTurn, in_flight: inflight, per_hour: hourly },
  };
}

/** Counts only, read-only, from the desktop dev stack's control-plane SQLite files. */
export function controlPlaneCounts(base = join(homedir(), "Library/Application Support/dev.alethio.desktop/cp")) {
  if (!existsSync(base)) return { found: false };
  const out = { found: true, sessions: 0, model_calls: 0, max_calls_per_turn: null, max_calls_per_hour: null, files: 0 };
  for (const cls of readdirSync(base)) {
    for (const f of readdirSync(join(base, cls)).filter((x) => x.endsWith(".sqlite") && x !== "metadata.sqlite")) {
      out.files++;
      const db = new DatabaseSync(join(base, cls, f), { readOnly: true });
      try {
        const tables = new Set(db.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name));
        if (tables.has("sessions")) out.sessions += db.prepare("select count(*) n from sessions").get().n;
        if (tables.has("events")) {
          const cols = db.prepare("pragma table_info(events)").all().map((c) => c.name);
          if (cols.includes("kind")) {
            out.model_calls += db.prepare("select count(*) n from events where kind = 'model_call'").get().n;
            if (cols.includes("turn")) {
              const m = db.prepare("select max(n) m from (select count(*) n from events where kind = 'model_call' group by turn)").get().m;
              out.max_calls_per_turn = Math.max(out.max_calls_per_turn ?? 0, m ?? 0);
            }
            const tcol = cols.find((c) => c === "at" || c === "ts" || c === "created_at");
            if (tcol) {
              const m = db.prepare(`select max(n) m from (select count(*) n from events where kind = 'model_call' group by cast(${tcol} / 3600000 as integer))`).get().m;
              out.max_calls_per_hour = Math.max(out.max_calls_per_hour ?? 0, m ?? 0);
            }
          }
        }
      } finally {
        db.close();
      }
    }
  }
  return out;
}

/** Pids listening on 1455 right now. */
function listeners1455() {
  try {
    return execFileSync("/usr/sbin/lsof", ["-nP", "-iTCP:1455", "-sTCP:LISTEN", "-Fp"], { encoding: "utf8" }).split("\n").filter((l) => l.startsWith("p")).map((l) => Number(l.slice(1)));
  } catch {
    return [];
  }
}

/** Row 12: every outcome of §1.8's table per harness, each in a fresh session, 60 s each. */
export async function row12(fake, dir, trail, { cases = Object.keys(CASES), parallel = 6 } = {}) {
  const before1455 = listeners1455();
  const seen1455 = new Set();
  const poll = setInterval(() => listeners1455().forEach((p) => !before1455.includes(p) && seen1455.add(p)), 2000);
  const jobs = HARNESSES.flatMap((h) => cases.map((c) => ({ h, c })));
  const results = {};
  let next = 0;
  async function worker() {
    while (next < jobs.length) {
      const { h, c } = jobs[next++];
      const prefix = `/h/${h}-r12-${c}`;
      const d = join(dir, `r12-${h}-${c}`);
      mkdirSync(d, { recursive: true });
      const s = await runSession(h, { dir: d, model: PLAN_MODEL, baseUrl: `${fake.url}${prefix}/v1`, turns: [`Do the task. [[fake:case=${c}]]`], turnTimeoutMs: 60_000, codexExtra: CODEX_COMPACT });
      const t0 = s.turns[0]?.started ?? 0;
      const reqs = forPrefix(fake, prefix).filter((r) => r.method === "POST" && ts(r) <= t0 + 60_000);
      const main = reqs.filter((r) => (r.tools ?? []).length > 0 || (r.input ?? []).some((i) => i.type === "additional_tools"));
      results[`${h}/${c}`] = {
        harness: h,
        case: c,
        attempts: main.length,
        retries: Math.max(0, main.length - 1),
        helper_requests: reqs.length - main.length,
        span_ms: main.length > 1 ? ts(main.at(-1)) - ts(main[0]) : 0,
        stop: s.turns[0]?.stop ?? s.error ?? null,
        error_text: (s.turns[0]?.error ?? s.error ?? "").slice(0, 200),
        text_tail: (s.turns[0]?.text_tail ?? "").slice(-200),
        update_kinds: s.turns[0]?.update_kinds ?? [],
        browser_opened: s.browser_opened,
        authenticate: s.authenticate,
        auth_methods: s.auth_methods,
        websocket: reqs.some((r) => r.upgrade) ? "upgrade_seen" : "none",
      };
    }
  }
  await Promise.all(Array.from({ length: parallel }, worker));
  clearInterval(poll);
  const all = Object.values(results);
  const signIn = all.filter((r) => r.browser_opened || r.authenticate > 0);
  const listened = seen1455.size > 0;
  const unavailable = HARNESSES.map((h) => results[`${h}/unavailable`]?.attempts ?? 0);
  const codexTrail = trail?.codex?.requests ?? [];
  const codex = {
    config_accepted: all.filter((r) => r.harness === "codex").every((r) => r.stop !== null && !/unknown field|invalid configuration/i.test(r.error_text)),
    websocket: all.some((r) => r.harness === "codex" && r.websocket !== "none") || codexTrail.some((r) => r.upgrade) ? "opened" : "none",
    compaction_routes: uniq(codexTrail.map((r) => r.route)),
  };
  const stops = [];
  if (signIn.length || listened) stops.push(`own_sign_in ${uniq(signIn.map((r) => `${r.harness}/${r.case}`)).join(",")}${listened ? " port_1455" : ""}`);
  if (codex.compaction_routes.some((r) => r !== "responses" && r !== "models")) stops.push("compaction_other_path");
  return {
    outcome: stops.length ? `stop ${stops.join("; ")}` : "recorded",
    results,
    listened_1455: [...seen1455],
    codex,
    data: { unavailable_fail_after: unavailable.some((n) => n > 0) ? Math.min(...unavailable.filter((n) => n > 0)) : null },
    unavailable_attempts: Object.fromEntries(HARNESSES.map((h, i) => [h, unavailable[i]])),
  };
}
