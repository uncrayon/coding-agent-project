// P0 probe Worker for docs/M4-PLAN.md §5 rows 1, 2, 5, 12, 13, 14 and 15. Deployed as alethio-dev-p0
// (never as alethio-dev) and deleted by m4-probe.mjs; run unchanged on local workerd and Celld.
// Every route except the page and the WebSocket echo needs the x-probe-key header.
import { DurableObject } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import { lean } from "lean";

const MAX_SAFE = "9007199254740991";
const plan = (ref) =>
  `CASE typeof(${ref}) WHEN 'blob' THEN json_object('$hex', lower(hex(${ref}))) WHEN 'real' THEN json_object('$real', printf('%!.17g', ${ref})) WHEN 'integer' THEN CASE WHEN abs(${ref}) > ${MAX_SAFE} THEN json_object('$int', CAST(${ref} AS TEXT)) ELSE ${ref} END ELSE ${ref} END`;
const wrapped = (ref) =>
  `json(CASE typeof(${ref}) WHEN 'blob' THEN json_object('$hex', lower(hex(${ref}))) WHEN 'real' THEN json_object('$real', printf('%!.17g', ${ref})) WHEN 'integer' THEN CASE WHEN ${ref} > ${MAX_SAFE} OR ${ref} < -${MAX_SAFE} THEN json_object('$int', CAST(${ref} AS TEXT)) ELSE json_quote(${ref}) END ELSE json_quote(${ref}) END)`;
const ENCODERS = { plan, wrapped };

function installCapture(sql, table, encode) {
  const cols = sql.exec("SELECT name, pk FROM pragma_table_info(?) ORDER BY cid", table).toArray();
  const keys = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
  const obj = (alias, list) => `json_object(${list.map((c) => `'${c.name}', ${encode(`${alias}."${c.name}"`)}`).join(", ")})`;
  const guard = "WHEN (SELECT value FROM repl_state WHERE key = 'capture') = '1'";
  for (const op of ["insert", "update", "delete"]) sql.exec(`DROP TRIGGER IF EXISTS "cap_${table}_${op}"`);
  sql.exec(`CREATE TRIGGER "cap_${table}_insert" AFTER INSERT ON "${table}" ${guard} BEGIN INSERT INTO repl_pending(t, op, data) VALUES ('${table}', 'put', ${obj("NEW", cols)}); END`);
  sql.exec(`CREATE TRIGGER "cap_${table}_update" AFTER UPDATE ON "${table}" ${guard} BEGIN INSERT INTO repl_pending(t, op, data) VALUES ('${table}', 'put', ${obj("NEW", cols)}); END`);
  sql.exec(`CREATE TRIGGER "cap_${table}_delete" AFTER DELETE ON "${table}" ${guard} BEGIN INSERT INTO repl_pending(t, op, data) VALUES ('${table}', 'del', ${obj("OLD", keys)}); END`);
}

function triggerCase(sql, name, encode) {
  const out = { encoder: name, steps: [] };
  const step = (label, fn) => {
    try {
      out.steps.push({ label, ok: true, value: fn() ?? null });
    } catch (e) {
      out.steps.push({ label, ok: false, error: String(e.message ?? e) });
    }
  };
  for (const t of ["cap_t", "cap_k", "repl_pending", "repl_state"]) sql.exec(`DROP TABLE IF EXISTS ${t}`);
  sql.exec("CREATE TABLE repl_state(key TEXT PRIMARY KEY, value TEXT)");
  sql.exec("CREATE TABLE repl_pending(id INTEGER PRIMARY KEY, t TEXT NOT NULL, op TEXT NOT NULL, data TEXT NOT NULL)");
  sql.exec("CREATE TABLE cap_t(id INTEGER PRIMARY KEY, k TEXT UNIQUE, b BLOB, r REAL, n INTEGER, s TEXT)");
  sql.exec("CREATE TABLE cap_k(a TEXT, b INTEGER, v TEXT, PRIMARY KEY (a, b))");
  step("install", () => {
    installCapture(sql, "cap_t", encode);
    installCapture(sql, "cap_k", encode);
  });
  sql.exec("INSERT INTO repl_state VALUES ('capture', '1')");
  const pending = () => sql.exec("SELECT t, op, data FROM repl_pending ORDER BY id").toArray().map((r) => ({ t: r.t, op: r.op, data: JSON.parse(r.data) }));
  const take = () => {
    const p = pending();
    sql.exec("DELETE FROM repl_pending");
    return p;
  };
  step("insert", () => {
    sql.exec("INSERT INTO cap_t VALUES (1, 'a', x'00ff', 0.1, 9223372036854775807, 'héllo \u{1F600}')");
    return take();
  });
  step("upsert_update", () => {
    sql.exec("INSERT INTO cap_t(id, k, s) VALUES (1, 'a', 'up') ON CONFLICT(id) DO UPDATE SET s = excluded.s");
    return take();
  });
  step("empty_blob_small_int", () => {
    sql.exec("INSERT INTO cap_t VALUES (2, 'b', x'', -5.5e300, -42, NULL)");
    return take();
  });
  step("composite_key_delete", () => {
    sql.exec("INSERT INTO cap_k VALUES ('x', 7, 'v')");
    sql.exec("DELETE FROM cap_k WHERE a = 'x'");
    return take();
  });
  step("delete", () => {
    sql.exec("DELETE FROM cap_t WHERE id = 2");
    return take();
  });
  step("upsert_secondary_conflict_raises", () => {
    try {
      sql.exec("INSERT INTO cap_t(id, k) VALUES (3, 'a') ON CONFLICT(id) DO UPDATE SET k = excluded.k");
      return { raised: false, pending: take() };
    } catch (e) {
      return { raised: true, error: String(e.message), pending: take() };
    }
  });
  step("int64_min", () => {
    try {
      sql.exec("INSERT INTO cap_t(id, n) VALUES (4, -9223372036854775808)");
      return { raised: false, pending: take() };
    } catch (e) {
      return { raised: true, error: String(e.message), pending: take() };
    }
  });
  step("capture_off", () => {
    sql.exec("UPDATE repl_state SET value = '0' WHERE key = 'capture'");
    sql.exec("INSERT INTO cap_t(id, k) VALUES (5, 'off')");
    return take();
  });
  return out;
}

function expectedOk(r) {
  const s = Object.fromEntries(r.steps.map((x) => [x.label, x]));
  const row = s.insert?.value?.[0]?.data;
  return Boolean(
    s.install?.ok &&
      row &&
      typeof row.b === "object" &&
      row.b.$hex === "00ff" &&
      row.r?.$real === "0.10000000000000001" &&
      row.n?.$int === "9223372036854775807" &&
      row.s === "héllo \u{1F600}" &&
      s.upsert_update?.value?.length === 1 &&
      s.upsert_update.value[0].op === "put" &&
      s.upsert_update.value[0].data.s === "up" &&
      s.empty_blob_small_int?.value?.[0]?.data?.b?.$hex === "" &&
      s.empty_blob_small_int.value[0].data.n === -42 &&
      s.composite_key_delete?.value?.[1]?.op === "del" &&
      JSON.stringify(s.composite_key_delete.value[1].data) === JSON.stringify({ a: "x", b: 7 }) &&
      JSON.stringify(s.delete?.value?.[0]?.data) === JSON.stringify({ id: 2 }) &&
      s.upsert_secondary_conflict_raises?.value?.raised === true &&
      s.capture_off?.value?.length === 0,
  );
}

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

export class Probe extends DurableObject {
  sql = this.ctx.storage.sql;

  async fetch(req) {
    const op = new URL(req.url).pathname.split("/").at(-1);
    try {
      return Response.json(await this[`op_${op}`](req));
    } catch (e) {
      return Response.json({ error: String(e?.message ?? e) }, { status: 500 });
    }
  }

  op_triggers() {
    const results = Object.entries(ENCODERS).map(([name, enc]) => {
      const r = triggerCase(this.sql, name, enc);
      return { ...r, ok: expectedOk(r) };
    });
    let sqlite = null;
    try {
      sqlite = this.sql.exec("SELECT sqlite_version() AS v").one().v;
    } catch (e) {
      sqlite = `unavailable: ${e.message}`;
    }
    return { results, sqlite };
  }

  op_zlib() {
    const data = new TextEncoder().encode(`${"alethio ".repeat(4000)}${crypto.randomUUID()}`);
    const z = deflateSync(data);
    const buf = new Uint8Array(z.length + 64);
    buf.set(z);
    buf.fill(0xab, z.length);
    const r = inflateSync(buf, { info: true });
    return { ok: r.engine?.bytesWritten === z.length && r.buffer.length === data.length, consumed: r.engine?.bytesWritten ?? null, compressed: z.length };
  }

  async op_index(req) {
    const buf = new Uint8Array(await req.arrayBuffer());
    const t0 = Date.now();
    const r = lean(buf);
    let maxObject = 0;
    for (const o of r.objects) maxObject = Math.max(maxObject, o.stop - o.dataAt);
    return { ok: true, bytes: buf.length, count: r.count, commits: r.commits.length, max_object: maxObject, id: r.id, ms: Date.now() - t0 };
  }

  op_apply_setup() {
    this.sql.exec("DROP TABLE IF EXISTS repl_log");
    this.sql.exec("DROP TABLE IF EXISTS ship_rows");
    this.sql.exec("CREATE TABLE repl_log(seq INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, ts TEXT NOT NULL, kind TEXT NOT NULL, cmds TEXT NOT NULL, changes TEXT NOT NULL, sha TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE ship_rows(id INTEGER PRIMARY KEY, data TEXT)");
    return { ok: true };
  }

  async op_apply(req) {
    const batch = await req.json();
    let prev = this.sql.exec("SELECT sha FROM repl_log ORDER BY seq DESC LIMIT 1").toArray()[0]?.sha ?? "0".repeat(64);
    this.ctx.storage.transactionSync(() => {
      for (const e of batch.entries) {
        const body = JSON.stringify({ seq: e.seq, epoch: 17, ts: e.ts, kind: "changes", cmds: [], changes: e.changes });
        prev = sha256(`${prev}\n${body}`);
        this.sql.exec("INSERT INTO repl_log VALUES (?, 17, ?, 'changes', '[]', ?, ?)", e.seq, e.ts, JSON.stringify(e.changes), prev);
        for (const c of e.changes) this.sql.exec("INSERT OR REPLACE INTO ship_rows(id, data) VALUES (?, ?)", c.row.id, c.row.data);
      }
    });
    return { ok: true, entries: batch.entries.length, tip: prev };
  }

  async op_import(req) {
    const page = await req.json();
    this.ctx.storage.transactionSync(() => {
      for (const r of page.rows) this.sql.exec("INSERT OR REPLACE INTO ship_rows(id, data) VALUES (?, ?)", r.id, r.data);
    });
    return { ok: true, rows: page.rows.length };
  }

  op_burst() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS burst(id INTEGER PRIMARY KEY, v TEXT)");
    const before = this.sql.exec("SELECT count(*) AS n FROM burst").one().n;
    this.ctx.storage.transactionSync(() => {
      for (let i = 0; i < 1000; i++) this.sql.exec("INSERT INTO burst(v) VALUES (?)", `row-${i}`);
    });
    return { ok: true, rows: this.sql.exec("SELECT count(*) AS n FROM burst").one().n - before };
  }

  async op_outbound(req) {
    const { via, target } = await req.json();
    const r = await fetch(`${via}${encodeURIComponent(target)}`);
    return { status: r.status, body: (await r.text()).slice(0, 200) };
  }

  async op_wipe() {
    await this.ctx.storage.deleteAll();
    return { ok: true };
  }
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>wait</title><body><script>
const ws = new WebSocket(location.origin.replace(/^http/, "ws") + "/ws");
let n = 0;
ws.onopen = () => ws.send("ping-" + n);
ws.onmessage = (e) => { n++; document.title = e.data; if (n < 3) setTimeout(() => ws.send("ping-" + n), 2000); };
ws.onclose = () => { document.title = "closed after " + n; };
</script></body>`;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/") return new Response(PAGE, { headers: { "content-type": "text/html" } });
    if (url.pathname === "/health") return new Response("probe ok");
    if (url.pathname === "/ws") {
      if (req.headers.get("upgrade") !== "websocket") return new Response("upgrade required", { status: 426 });
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.addEventListener("message", (e) => server.send(`echo:${e.data}`));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (!env.PROBE_KEY || req.headers.get("x-probe-key") !== env.PROBE_KEY) return new Response("forbidden", { status: 403 });
    if (url.pathname === "/envkeys") return Response.json(Object.keys(env).sort());
    const m = /^\/do\/([a-z0-9-]+)\/([a-z_]+)$/.exec(url.pathname);
    if (!m) return new Response("not found", { status: 404 });
    try {
      return await env.PROBE.get(env.PROBE.idFromName(m[1])).fetch(req);
    } catch (e) {
      return Response.json({ error: String(e?.message ?? e), thrown: true }, { status: 500 });
    }
  },
};
