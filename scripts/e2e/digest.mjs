// Independent checks for scripts/e2e/m4.mjs (docs/M4-PLAN.md §6): per-table digests of a replicated
// object, from a local deployment's SQLite files or from Cloudflare's snapshot pages, and the chain
// sha recomputed from a local repl_log with this file's own JCS. Nothing here imports apps/.
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const REPL = ["repl_log", "repl_pending", "repl_state", "repl_quarantine", "local_meta"];
/** Deployment-local tables per class, transcribed from §1.3. */
export const LOCAL = {
  UserDO: [...REPL, "pairing_codes", "a2a_sends", "login_nonces", "repl_progress", "repl_attached"],
  RegistryDO: REPL,
  SessionDO: REPL,
  SwarmDO: REPL,
  TaskBoardDO: REPL,
  TopicDO: REPL,
  RepoDO: REPL,
};
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** RFC 8785 for the values a replication entry holds: keys in UTF-16 order, integers only. */
export function jcs(v) {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`not a safe integer: ${v}`);
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(jcs).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${jcs(v[k])}`).join(",")}}`;
}

/** Canonical row text for digests: sorted keys, REALs re-encoded as the shortest round trip (P0 §3.2). */
function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if ("$real" in v && Object.keys(v).length === 1) return canonical({ $real: String(Number(v.$real)) });
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
}

function digestRows(rows) {
  const h = createHash("sha256");
  rows.forEach((r, i) => h.update(`${i ? "\n" : ""}${canonical(r)}`));
  return { rows: rows.length, sha: h.digest("hex") };
}

const open = (file) => new DatabaseSync(file, { readOnly: true });

/** Every captured table of one object's SQLite file, digested in primary-key order. */
export function fileDigests(file, cls) {
  const db = open(file);
  try {
    const local = LOCAL[cls];
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => t.name).filter((t) => !t.startsWith("sqlite_") && !t.startsWith("_cf_") && !local.includes(t));
    const out = {};
    for (const t of tables) {
      const cols = db.prepare(`SELECT name, pk FROM pragma_table_info('${t}') ORDER BY cid`).all();
      const keys = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => `"${c.name}"`);
      const sel = cols.map((c) => `typeof("${c.name}") AS "t_${c.name}", CAST("${c.name}" AS TEXT) AS "x_${c.name}", hex("${c.name}") AS "h_${c.name}"`).join(", ");
      const rows = db.prepare(`SELECT ${sel} FROM "${t}" ORDER BY ${keys.join(", ")}`).all().map((row) => {
        const r = {};
        for (const c of cols) {
          const type = row[`t_${c.name}`];
          const text = row[`x_${c.name}`];
          r[c.name] = type === "null" ? null : type === "integer" ? (Number.isSafeInteger(Number(text)) ? Number(text) : { $int: text }) : type === "real" ? { $real: text } : type === "blob" ? { $hex: row[`h_${c.name}`].toLowerCase() } : text;
        }
        return r;
      });
      out[t] = digestRows(rows);
    }
    const schema = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value ?? 0);
    return { tables: out, schema };
  } finally {
    db.close();
  }
}

/** The replication set a deployment belongs to, from its hello: every snapshot page request must name it. */
export async function setOf(cpUrl, secret) {
  const r = await fetch(`${cpUrl}/repl/_/hello`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ probe: [] }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await r.json().catch(() => null);
  if (r.status !== 200 || !body) throw new Error(`hello ${cpUrl}: ${r.status} ${JSON.stringify(body).slice(0, 200)}`);
  return body.set;
}

/** The same digests from read-only snapshot pages a deployment serves behind the replication secret. */
export async function pageDigests(cpUrl, secret, cls, name, schema, set) {
  const acc = {};
  let cursor = null;
  for (let i = 0; i < 10_000; i++) {
    const r = await fetch(`${cpUrl}/repl/${cls}/${encodeURIComponent(name)}/snapshot`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ set, from: "e2e", schema, cursor, stream: "digest", read_only: true }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await r.text().catch((e) => `<body read failed: ${e?.cause?.code ?? e?.message}>`);
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    if (r.status !== 200 || !body || body.error) {
      const h = [...r.headers].map(([k, v]) => `${k}=${v}`).join(" ");
      throw new Error(`snapshot ${name}: ${r.status} ${JSON.stringify(body).slice(0, 200)} [${h}] ${text.slice(0, 300).replace(/\s+/g, " ")}`);
    }
    if (body.table) (acc[body.table] ??= []).push(...body.rows);
    if (!body.next) break;
    cursor = body.next;
  }
  return Object.fromEntries(Object.entries(acc).map(([t, rows]) => [t, digestRows(rows)]));
}

/** The SQLite file of `name` in a local workerd data dir: UserDO by its tables, others by their repl conf. */
export function objectFile(data, cls, name) {
  const dir = join(data, `control-plane-${cls}`);
  if (!existsSync(dir)) return null;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sqlite") && x !== "metadata.sqlite")) {
    const db = open(join(dir, f));
    try {
      const hit =
        cls === "UserDO"
          ? db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'devices'").get()
          : db.prepare("SELECT value FROM repl_state WHERE key IN ('conf', 'name')").all().some((r) => r.value.includes(`"${name}"`) || r.value === name);
      if (hit) return join(dir, f);
    } catch {
      // Not a replicated object, or not this one.
    } finally {
      db.close();
    }
  }
  return null;
}

/** The objects a local deployment's UserDO lists (plus UserDO and the registry), from its file. */
export function localObjects(data) {
  const userFile = objectFile(data, "UserDO", "user:default");
  const db = open(userFile);
  try {
    const rows = db.prepare("SELECT name, class FROM objects ORDER BY name").all().filter((r) => r.class in LOCAL && r.class !== "UserDO" && r.name !== "registry:default");
    return [{ name: "user:default", class: "UserDO" }, { name: "registry:default", class: "RegistryDO" }, ...rows.map((r) => ({ name: r.name, class: r.class }))];
  } finally {
    db.close();
  }
}

/** The chain sha of a local repl_log, recomputed from genesis; null when the log does not start at seq 1. */
export function chainOf(file) {
  const db = open(file);
  try {
    const rows = db.prepare("SELECT seq, epoch, ts, kind, cmds, changes, sha FROM repl_log ORDER BY seq").all();
    if (!rows.length) return { sha: "0".repeat(64), seq: 0, ok: true };
    if (rows[0].seq !== 1) return { sha: rows.at(-1).sha, seq: rows.at(-1).seq, ok: null };
    let prev = "0".repeat(64);
    for (const r of rows) {
      const e = { seq: r.seq, epoch: r.epoch, ts: r.ts, kind: r.kind, cmds: JSON.parse(r.cmds), changes: JSON.parse(r.changes) };
      const sha = sha256(`${prev}\n${jcs(e)}`);
      if (sha !== r.sha) return { sha, seq: r.seq, ok: false };
      prev = sha;
    }
    return { sha: prev, seq: rows.at(-1).seq, ok: true };
  } finally {
    db.close();
  }
}

/**
 * Digests of every object `objects` names on each deployment: `{ name, class, by: { <cp>: tables } }`.
 * A deployment is `{ cp, data }` (local files) or `{ cp, url, secret }` (snapshot pages).
 */
export async function compare(objects, deployments) {
  const out = [];
  const sets = {};
  for (const o of objects) {
    const by = {};
    let schema = 0;
    for (const d of deployments.filter((x) => x.data)) {
      const f = objectFile(d.data, o.class, o.name);
      const r = f ? fileDigests(f, o.class) : { tables: null, schema: 0 };
      by[d.cp] = r.tables;
      schema = r.schema || schema;
    }
    for (const d of deployments.filter((x) => x.url)) {
      by[d.cp] = await (async () => pageDigests(d.url, d.secret, o.class, o.name, schema, (sets[d.cp] ??= await setOf(d.url, d.secret))))().catch((e) => ({ error: String(e.message ?? e) }));
    }
    const texts = Object.values(by).map((t) => canonical(t));
    out.push({ ...o, by, equal: texts.every((t) => t === texts[0]) && Object.values(by).every((t) => t && !t.error) });
  }
  return out;
}
