import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { CpId, ReplEntry, SnapshotPage, SqlJson, TableDigest } from "@alethio/protocol";
import { createHash } from "node:crypto";
import type { ReplObject } from "../src/repl/object.ts";
import { simObject } from "../src/repl/sim.ts";
import { call, deployment, readDb, repl, sqliteFiles, type Deployment } from "./repl-stack.ts";
import { freePort } from "./lib.ts";

const local = { cp: "local" as CpId, index: 1, url: "http://local" };
const cf = { cp: "cf" as CpId, index: 2, url: "http://cf" };
const STEPS = [
  [
    "CREATE TABLE items(id INTEGER PRIMARY KEY, k TEXT UNIQUE, v TEXT, r REAL, b BLOB)",
    "CREATE TABLE pairs(a TEXT, b INTEGER, v TEXT, PRIMARY KEY (a, b))",
    "CREATE TABLE agents(name TEXT PRIMARY KEY, session TEXT UNIQUE)",
  ],
];

/** A seeded pseudo-random source, so a failure replays. */
function rng(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s % n;
  };
}

function write(o: ReplObject, stmts: [string, ...SqlValue[]][], key = `k${Math.random()}`): ReplEntry[] {
  return o.store.tx(() => {
    for (const [q, ...b] of stmts) o.sql.exec(q, ...b);
    return o.commit({ method: "write", args: { n: stmts.length }, key });
  });
}

/** Imports every page `primary` exports for `replica`, running `between` after each page. */
function bootstrap(primary: ReplObject, replica: ReplObject, between: () => void = () => {}): SnapshotPage[] {
  const pages: SnapshotPage[] = [];
  let cursor: SnapshotPage["next"] = null;
  for (;;) {
    const page = primary.snapshot({ from: replica.self!.cp, schema: primary.schema(), cursor });
    assert.ok(!("error" in page), JSON.stringify(page));
    pages.push(page);
    const r = replica.importPage(page, primary.self!.cp, cursor === null);
    assert.ok(r.ok, JSON.stringify(r));
    if (!page.next) return pages;
    cursor = page.next;
    between();
  }
}

/** Ships every entry the replica lacks. */
function catchUp(primary: ReplObject, replica: ReplObject): void {
  for (;;) {
    const prev = replica.tip();
    const entries = primary.entriesAfter(prev.seq);
    if (!entries.length) return;
    const r = replica.ship({ from: primary.self!.cp, schema: primary.schema(), epoch: primary.view().epoch, prev, entries });
    assert.ok(r.ok, JSON.stringify(r));
  }
}

const digests = (o: ReplObject) => o.digest().tables;

describe("repl-apply (node:sqlite, the real capture and apply code)", () => {
  test("repl-apply: apply with capture off writes no pending rows", () => {
    const p = simObject("TopicDO", local, STEPS);
    const r = simObject("TopicDO", cf, STEPS);
    write(p, [["INSERT INTO items(id, k, v) VALUES (1, 'a', 'x')"], ["INSERT INTO pairs VALUES ('p', 1, 'v')"]]);
    bootstrap(p, r);
    write(p, [["UPDATE items SET v = 'y'"], ["DELETE FROM pairs"]]);
    catchUp(p, r);
    assert.equal(r.sql.exec<{ n: number }>("SELECT count(*) AS n FROM repl_pending").toArray()[0]!.n, 0);
    assert.equal(r.commit(null).length, 0, "nothing for the replica to cut");
    assert.deepEqual(digests(r), digests(p));
    assert.deepEqual(r.tip(), p.tip());
  });

  test("repl-apply: snapshot taken while 500 writes run, plus entries after as_of, has equal table digests to the primary", () => {
    const p = simObject("TopicDO", local, STEPS);
    const r = simObject("TopicDO", cf, STEPS);
    const rand = rng(7);
    for (let i = 0; i < 200; i++) write(p, [["INSERT INTO items(id, k, v, r, b) VALUES (?, ?, ?, ?, ?)", i, `k${i}`, "x".repeat(rand(300)), i / 7, new Uint8Array([i % 256, 7]).buffer]]);
    p.pageBytes = 2000;
    let writes = 0;
    const churn = () => {
      for (let j = 0; j < 20 && writes < 500; j++, writes++) {
        const id = rand(260);
        const op = rand(4);
        if (op === 0) write(p, [["DELETE FROM items WHERE id = ?", id]]);
        else if (op === 1) write(p, [["INSERT INTO items(id, k, v) VALUES (?, ?, 'new') ON CONFLICT(id) DO UPDATE SET v = 'up'", id, `n${id}-${writes}`]]);
        else if (op === 2) write(p, [["INSERT INTO pairs VALUES (?, ?, 'v') ON CONFLICT(a, b) DO UPDATE SET v = 'w'", `a${rand(5)}`, rand(50)]]);
        else write(p, [["UPDATE items SET v = ?, r = ? WHERE id = ?", `u${writes}`, writes / 3, id]]);
      }
    };
    const pages = bootstrap(p, r, churn);
    const writesDuring = writes;
    while (writes < 500) churn();
    assert.ok(pages.length > 20, `${pages.length} pages`);
    assert.ok(writesDuring >= 400, `${writesDuring} writes ran while the snapshot was taken`);
    assert.ok(pages[0]!.as_of.seq < p.tip().seq, "writes ran after as_of");
    catchUp(p, r);
    assert.deepEqual(digests(r), digests(p));
    assert.deepEqual(r.tip(), p.tip());
    assert.equal(r.view().role, "replica");
  });

  test("repl-apply: snapshot of a composite-key table resumes from a key cursor across pages", () => {
    const p = simObject("TopicDO", local, STEPS);
    const r = simObject("TopicDO", cf, STEPS);
    const stmts: [string, ...SqlValue[]][] = [];
    for (const a of ["x", "y", "z"]) for (let b = 0; b < 120; b++) stmts.push(["INSERT INTO pairs VALUES (?, ?, ?)", a, b, "v".repeat(20)]);
    write(p, stmts);
    p.pageBytes = 1500;
    const pages = bootstrap(p, r);
    const mid = pages.filter((pg) => pg.next?.table === "pairs" && pg.next.after.length === 2);
    assert.ok(mid.length >= 3, `${mid.length} composite cursors`);
    assert.deepEqual(mid[0]!.next!.after.length, 2);
    const keys = pages.filter((pg) => pg.table === "pairs").flatMap((pg) => pg.rows.map((row) => `${row.a}/${row.b}`));
    assert.equal(keys.length, 360);
    assert.equal(new Set(keys).size, 360, "no row twice, none skipped");
    assert.deepEqual(digests(r), digests(p));
  });

  test("repl-apply: a REPLACE that deletes a row on a secondary UNIQUE conflict logs no del, and the upsert raises instead", () => {
    const p = simObject("TopicDO", local, STEPS);
    const r = simObject("TopicDO", cf, STEPS);
    write(p, [["INSERT INTO agents VALUES ('a', 's1')"], ["INSERT INTO agents VALUES ('b', 's2')"]]);
    bootstrap(p, r);
    const [raw] = write(p, [["INSERT OR REPLACE INTO agents VALUES ('c', 's1')"]]);
    assert.deepEqual(raw!.changes, [{ t: "agents", op: "put", row: { name: "c", session: "s1" } }], "row 'a' left the primary with no del in the log");
    assert.ok(!p.sql.exec("SELECT 1 FROM agents WHERE name = 'a'").toArray().length);
    catchUp(p, r);
    assert.deepEqual(digests(r), digests(p), "the replica's put mirrors the REPLACE, so it converges anyway");
    assert.throws(() => write(p, [["INSERT INTO agents VALUES ('d', 's2') ON CONFLICT(name) DO UPDATE SET session = excluded.session"]]), /UNIQUE/);
    assert.equal(p.sql.exec<{ n: number }>("SELECT count(*) AS n FROM repl_pending").toArray()[0]!.n, 0, "the raised upsert left nothing pending");
    write(p, [["INSERT INTO agents VALUES ('b', 's9') ON CONFLICT(name) DO UPDATE SET session = excluded.session"]]);
    catchUp(p, r);
    assert.deepEqual(digests(r), digests(p));
  });
});

/** Independent of src/repl: typed reads with node:sqlite, its own canonical JSON and REAL normalization. */
function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  return `{${Object.keys(v as object)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

function independentDigests(file: string, local: string[]): TableDigest[] {
  const db = readDb(file);
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
    .map((t) => t.name)
    .filter((t) => !t.startsWith("sqlite_") && !t.startsWith("_cf_") && !local.includes(t));
  return tables.map((t) => {
    const cols = db.prepare(`SELECT name, pk FROM pragma_table_info('${t}') ORDER BY cid`).all() as { name: string; pk: number }[];
    const keys = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => `"${c.name}"`);
    const sel = cols.map((c) => `typeof("${c.name}") AS "t_${c.name}", CAST("${c.name}" AS TEXT) AS "x_${c.name}", hex("${c.name}") AS "h_${c.name}"`).join(", ");
    const rows = db.prepare(`SELECT ${sel} FROM "${t}" ORDER BY ${keys.join(", ")}`).all() as Record<string, string | null>[];
    const h = createHash("sha256");
    rows.forEach((row, i) => {
      const out: Record<string, SqlJson> = {};
      for (const c of cols) {
        const type = row[`t_${c.name}`];
        const text = row[`x_${c.name}`] ?? null;
        if (type === "null") out[c.name] = null;
        else if (type === "integer") out[c.name] = Number.isSafeInteger(Number(text)) && Math.abs(Number(text)) <= Number.MAX_SAFE_INTEGER ? Number(text) : { $int: text! };
        else if (type === "real") out[c.name] = { $real: String(Number(text)) };
        else if (type === "blob") out[c.name] = { $hex: row[`h_${c.name}`]!.toLowerCase() };
        else out[c.name] = text;
      }
      h.update(`${i ? "\n" : ""}${canonical(out)}`);
    });
    return { table: t, rows: rows.length, sha: h.digest("hex") };
  });
}

describe("repl-apply (real workerd)", () => {
  let d: Deployment;
  before(async () => {
    d = await deployment(await freePort(), "local", 1);
  });
  after(async () => {
    await d?.stop();
  });

  test("repl-apply: digest of every class matches an independent node:sqlite computation over the same file", async () => {
    const objects: [string, string][] = [
      ["UserDO", "user:default"],
      ["RegistryDO", "registry:default"],
      ["TopicDO", "topic:00000000000000000000000001:t"],
      ["TaskBoardDO", "board:00000000000000000000000001"],
      ["SessionDO", "session:00000000000000000000000009"],
      ["SwarmDO", "swarm:00000000000000000000000009"],
      ["RepoDO", "repo:default:digest"],
    ];
    await call(d, "UserDO", "user:default", "mintA2aToken", ["https://a2a.example/x"]);
    await call(d, "RegistryDO", "registry:default", "put", [{ kind: "skill", name: "dg", description: "d", body: "b" }, "device:00000000000000000000000001"]);
    await call(d, "TopicDO", objects[2]![1], "subscribe", ["root", "session:00000000000000000000000001"]);
    await call(d, "TaskBoardDO", objects[3]![1], "write", ["root", { op: "add", task: "t1", title: "T", files: [] }, null]);
    for (const [cls, name] of objects.slice(4)) await call(d, cls, name, "__sql", [["INSERT INTO meta(key, value) VALUES ('digest-probe', '0.1') ON CONFLICT(key) DO NOTHING"], null, false]);
    await call(d, "TopicDO", objects[2]![1], "__sql", [["CREATE TABLE IF NOT EXISTS typed(id INTEGER PRIMARY KEY, r REAL, b BLOB, n INTEGER)", "INSERT INTO typed VALUES (1, 0.1, X'00ff', 9223372036854775807), (2, 1e300, X'', -5)"], null, true]);
    const { LOCAL_TABLES } = await import("../src/repl/classes.ts");
    for (const [cls, name] of objects) {
      const theirs = (await repl(d, cls, name, "digest")).body as { tables: TableDigest[] };
      const id = (await call(d, cls, name, "__query", ["SELECT value FROM meta WHERE key = 'schema_version'"])).result;
      assert.ok(id.length, `${cls} exists`);
      const files = sqliteFiles(d, cls);
      const mine = files.map((f) => independentDigests(f, [...LOCAL_TABLES[cls as keyof typeof LOCAL_TABLES]]));
      assert.ok(
        mine.some((m) => JSON.stringify(m) === JSON.stringify(theirs.tables)),
        `${cls}: ${JSON.stringify(theirs.tables).slice(0, 300)} vs ${JSON.stringify(mine).slice(0, 300)}`,
      );
    }
  });

  test("repl-apply: an M3 object with no log gets an initial epoch entry at its first write", async () => {
    const name = "topic:00000000000000000000000002:m3";
    await call(d, "TopicDO", name, "subscribe", ["root", "session:00000000000000000000000001"]);
    for (const q of ["UPDATE repl_state SET value = '0' WHERE key = 'capture'", "DELETE FROM repl_log", "DELETE FROM repl_state WHERE key IN ('role', 'seen')", "DELETE FROM epochs", "UPDATE repl_state SET value = '1' WHERE key = 'capture'"])
      assert.equal((await call(d, "TopicDO", name, "__query", [q])).error, null, "the object now looks as M3 left it");
    await call(d, "TopicDO", name, "subscribe", ["second", "session:00000000000000000000000002"]);
    const log = (await call(d, "TopicDO", name, "__query", ["SELECT seq, epoch, kind, changes FROM repl_log ORDER BY seq"])).result as { seq: number; epoch: number; kind: string; changes: string }[];
    assert.equal(log[0]!.kind, "epoch");
    assert.equal(log[0]!.epoch, 17, "round 1 of deployment index 1");
    const body = JSON.parse(JSON.parse(log[0]!.changes)[0].row.body);
    assert.deepEqual(body, { epoch: 17, primary: "local", mode: "initial", previous: null, forced_from: null });
    assert.equal(log[1]!.kind, "changes");
    assert.ok(JSON.parse(log[1]!.changes).some((c: { t: string }) => c.t === "subscribers"));
    const role = (await repl(d, "TopicDO", name, "role")).body;
    assert.equal(role.role, "primary");
    assert.equal(role.epoch, 17);
  });
});
