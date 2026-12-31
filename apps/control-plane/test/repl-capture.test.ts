import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { ReplEntry } from "@alethio/protocol";
import { applyEntry, capturedTables, cut, installCapture, MAX_ENTRY_BYTES, setCapture, tableMap } from "../src/repl/capture.ts";
import { LOCAL_TABLES as LOCAL, NON_RESENDABLE } from "../src/repl/classes.ts";
import { entrySha, GENESIS_SHA } from "../src/repl/jcs.ts";
import { memoryDb, nodeStore } from "../src/repl/sim.ts";
import { call, deployment, readDb, sqliteFiles, type Deployment } from "./repl-stack.ts";

const root = join(import.meta.dirname, "../../..");
const REPL_TABLES = [
  "CREATE TABLE repl_log(seq INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, ts TEXT NOT NULL, kind TEXT NOT NULL, cmds TEXT NOT NULL, changes TEXT NOT NULL, sha TEXT NOT NULL)",
  "CREATE TABLE repl_pending(id INTEGER PRIMARY KEY, t TEXT NOT NULL, op TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE repl_state(key TEXT PRIMARY KEY, value TEXT)",
  "CREATE TABLE repl_quarantine(seq INTEGER, epoch INTEGER, entry TEXT, parked_at TEXT, resent_at TEXT, outcome TEXT, PRIMARY KEY (seq, epoch))",
  "CREATE TABLE local_meta(key TEXT PRIMARY KEY, value TEXT)",
  "CREATE TABLE epochs(epoch INTEGER PRIMARY KEY, body TEXT)",
  "CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT)",
  "CREATE TABLE items(id INTEGER PRIMARY KEY, k TEXT UNIQUE, b BLOB, r REAL, n INTEGER, s TEXT)",
  "CREATE TABLE pairs(a TEXT, b INTEGER, v TEXT, PRIMARY KEY (a, b))",
];

function db() {
  const d = memoryDb();
  const store = nodeStore(d);
  for (const s of REPL_TABLES) store.sql.exec(s);
  installCapture(store.sql, "TopicDO");
  let e = 16;
  const commit = (cmd: ReplEntry["cmds"][number] | null = null) => cut(store.sql, cmd, e as never, new Date().toISOString());
  return { d, store, sql: store.sql, commit, setEpoch: (n: number) => (e = n) };
}

describe("repl-capture (node:sqlite, the real capture code)", () => {
  test("repl-capture: insert, update and delete of every captured table appear in the next entry", () => {
    const { sql, commit } = db();
    sql.exec("INSERT INTO items(id, k, s) VALUES (1, 'a', 'x')");
    sql.exec("INSERT INTO pairs VALUES ('p', 1, 'v')");
    sql.exec("INSERT INTO meta VALUES ('m', '1')");
    const [ins] = commit();
    assert.deepEqual(ins!.changes.map((c) => `${c.t}:${c.op}`), ["items:put", "pairs:put", "meta:put"]);
    sql.exec("UPDATE items SET s = 'y' WHERE id = 1");
    sql.exec("UPDATE pairs SET v = 'w'");
    sql.exec("UPDATE meta SET value = '2'");
    const [upd] = commit();
    assert.deepEqual(upd!.changes.map((c) => `${c.t}:${c.op}`), ["items:put", "pairs:put", "meta:put"]);
    assert.equal((upd!.changes[0] as unknown as { row: { s: string } }).row.s, "y");
    sql.exec("DELETE FROM items");
    sql.exec("DELETE FROM pairs");
    sql.exec("DELETE FROM meta");
    const [del] = commit();
    assert.deepEqual(del!.changes, [
      { t: "items", op: "del", key: { id: 1 } },
      { t: "pairs", op: "del", key: { a: "p", b: 1 } },
      { t: "meta", op: "del", key: { key: "m" } },
    ]);
    sql.exec("INSERT INTO pairs VALUES ('p', 1, 'v')");
    commit();
    sql.exec("UPDATE pairs SET b = 2");
    const [moved] = commit();
    assert.deepEqual(moved!.changes.map((c) => c.op), ["del", "put"], "a key change deletes the old key");
  });

  test("repl-capture: an upsert's update is captured as a put", () => {
    const { sql, commit } = db();
    sql.exec("INSERT INTO meta VALUES ('k', '1')");
    commit();
    sql.exec("INSERT INTO meta VALUES ('k', '2') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    const [e] = commit();
    assert.deepEqual(e!.changes, [{ t: "meta", op: "put", row: { key: "k", value: "2" } }]);
    assert.throws(() => sql.exec("INSERT INTO items(id, k) VALUES (1, 'a'), (2, 'a') ON CONFLICT(id) DO UPDATE SET k = excluded.k"), /UNIQUE/);
  });

  test("repl-capture: local tables are never captured", () => {
    const { sql, commit } = db();
    sql.exec("INSERT INTO local_meta VALUES ('kicked_seq', '7')");
    sql.exec("INSERT INTO repl_quarantine(seq, epoch) VALUES (1, 16)");
    assert.equal(commit().length, 0);
    assert.deepEqual(
      capturedTables(sql, "TopicDO").map((t) => t.name),
      ["epochs", "items", "meta", "pairs"],
    );
    for (const cls of ["UserDO", "SessionDO"] as const) assert.ok(!capturedTables(sql, cls).some((t) => t.name.startsWith("repl_") || t.name === "local_meta"));
  });

  test("repl-capture: a new column after a migration step is captured", () => {
    const { sql, commit } = db();
    sql.exec("ALTER TABLE items ADD COLUMN extra TEXT");
    installCapture(sql, "TopicDO");
    sql.exec("INSERT INTO items(id, extra) VALUES (5, 'new')");
    const [e] = commit();
    assert.equal((e!.changes[0] as { row: Record<string, unknown> }).row.extra, "new");
  });

  test("repl-capture: a blob round-trips as $hex, a real as $real, 2^63-1 as $int", () => {
    const a = db();
    a.sql.exec("INSERT INTO items(id, b, r, n, s) VALUES (1, X'00ff10', 0.1, 9223372036854775807, NULL)");
    a.sql.exec("INSERT INTO items(id, b, r, n) VALUES (2, X'', 1e300, -9223372036854775808)");
    a.sql.exec("INSERT INTO items(id, n) VALUES (3, 9007199254740991)");
    const [e] = a.commit();
    const rows = e!.changes.map((c) => (c as { row: Record<string, unknown> }).row);
    assert.deepEqual(rows[0], { id: 1, k: null, b: { $hex: "00ff10" }, r: { $real: "0.1" }, n: { $int: "9223372036854775807" }, s: null });
    assert.deepEqual(rows[1]!.n, { $int: "-9223372036854775808" });
    assert.deepEqual(rows[1]!.b, { $hex: "" });
    assert.equal(rows[2]!.n, 9007199254740991);
    const b = db();
    setCapture(b.sql, false);
    applyEntry(b.sql, tableMap(b.sql, "TopicDO"), e!);
    setCapture(b.sql, true);
    const q = "SELECT id, typeof(b) tb, hex(b) hb, typeof(r) tr, r, typeof(n) tn, CAST(n AS TEXT) n FROM items ORDER BY id";
    assert.deepEqual(b.sql.exec(q).toArray(), a.sql.exec(q).toArray());
    assert.equal(b.sql.exec<{ n: number }>("SELECT count(*) n FROM repl_pending").toArray()[0]!.n, 0);
  });

  test("repl-capture: an entry is at most 1 MiB and the command rides on the last", () => {
    const { sql, commit } = db();
    const big = "x".repeat(400_000);
    for (let i = 0; i < 6; i++) sql.exec("INSERT INTO items(id, s) VALUES (?, ?)", i, big);
    const entries = commit({ method: "write", args: { n: 6 }, key: "k6" });
    assert.ok(entries.length >= 3, `${entries.length} entries`);
    for (const e of entries) assert.ok(JSON.stringify(e).length <= MAX_ENTRY_BYTES, `entry ${e.seq} is ${JSON.stringify(e).length} bytes`);
    assert.deepEqual(entries.map((e) => e.cmds.length), [...entries.slice(1).map(() => 0), 1]);
    assert.equal(entries.reduce((n, e) => n + e.changes.length, 0), 6);
    let prev = GENESIS_SHA;
    for (const e of entries) {
      const { sha, ...body } = e;
      assert.equal(entrySha(prev, body), sha);
      prev = sha;
    }
  });

  test("repl-capture: chain sha of the same entries is the same in TS and the U1 Rust fixture", () => {
    const file = join(root, "packages/protocol/fixtures/replication/log.json");
    const log = JSON.parse(readFileSync(file, "utf8")) as ReplEntry[];
    let prev = GENESIS_SHA;
    for (const e of log) {
      const { sha, ...body } = e;
      assert.equal(entrySha(prev, body), sha, `entry ${e.seq}`);
      prev = sha;
    }
    const bin = join(root, "target/debug/jcs-check");
    const rust = existsSync(bin) ? (JSON.parse(execFileSync(bin, [file], { encoding: "utf8" })) as { chain: string }).chain : "7a4cb5b0869c38641bf5c3081f6605834196afeab93ebb50c5bb5c14e394feb0";
    assert.equal(prev, rust);
  });
});

/** One fixture call per public method of every replicated class; arguments are plausible, not always valid. */
const FIXTURES: Record<string, { name: string; calls: Record<string, unknown[]> }> = {
  UserDO: {
    name: "user:default",
    calls: {
      claim: ["0000-000000000000", "device", "phone", "unknown"],
      enroll: [{ device_id: "device:00000000000000000000000009", kind: "device", name: "x", credential: "0".repeat(64), at: "2026-11-05T00:00:00.000Z" }],
      mintCode: ["device:00000000000000000000000001", "node"],
      authenticate: ["0".repeat(64), "device"],
      settings: [],
      putSettings: [{ approvals_from_phone_only: false }],
      revokeSelf: ["device:00000000000000000000000009"],
      me: ["device:00000000000000000000000001"],
      listNodes: [],
      isHome: ["node:00000000000000000000000001"],
      createSession: ["device:00000000000000000000000001", { client_request_id: "crq-fixture", prompt: "hi", node: null, harness: "claude-code", model: "deepseek-flash", effort: null, repo: { provider: "node_local", node: "node:00000000000000000000000001", name: "scratch" } }, {}],
      mintA2aToken: ["https://a2a.example/sentinel-a2a-endpoint"],
      revokeA2aTokens: ["https://a2a.example/sentinel-a2a-endpoint"],
      a2aAuthorized: ["0".repeat(64)],
      a2aSendAllowed: ["0".repeat(64)],
      a2aLiveTrees: [],
      a2aTask: ["session:00000000000000000000000001"],
      a2aCreate: [{ message_id: "m-fixture", endpoint: "ep", text: "hi" }],
      createChild: [{ session: "session:00000000000000000000000002" }],
      upsertSummary: [{ session: "session:00000000000000000000000001", title: "t", state: "queued", node: "node:00000000000000000000000001", harness: "claude-code", model: "deepseek-flash", created_at: "2026-11-05T00:00:00.000Z", updated_at: "2026-11-05T00:00:00.000Z", last_seq: 1, pending_approvals: 0 }],
      listSessions: [],
      nodeSessions: ["node:00000000000000000000000001"],
      replRole: [],
      nodeHello: ["node:00000000000000000000000001", { harnesses: [], workspaces: [] }, "local"],
      nodeGone: ["node:00000000000000000000000001"],
      placementNodes: [],
      nodeViews: [],
      setLogin: ["node:00000000000000000000000001", { provider: "openai", action: { kind: "check" } }],
      removeNode: ["node:00000000000000000000000001"],
      deviceLive: ["device:00000000000000000000000001"],
      pairState: [],
      useLoginNonce: ["0".repeat(32), 4102444800],
      member: ["cf"],
      mintSourceSecret: ["gh"],
      ingestWebhook: ["gh", { event: "issue_comment", delivery: "d-fixture", signature: "sha256=00" }, new Uint8Array([123, 125])],
      listWorkItems: [],
      dismissWorkItem: [{ id: "wi_00000000000000000000000000" }],
      registerObject: ["repo:default:fixture", "RepoDO"],
      listObjects: ["RepoDO"],
    },
  },
  RegistryDO: {
    name: "registry:default",
    calls: {
      snapshot: [],
      put: [{ kind: "skill", name: "fixture-skill", description: "d", body: "b" }, "device:00000000000000000000000001"],
      remove: ["skill", "fixture-skill", "device:00000000000000000000000001"],
    },
  },
  SessionDO: {
    name: "session:00000000000000000000000001",
    calls: {
      init: [{ session: "session:00000000000000000000000001", device: "device:00000000000000000000000001", prompt: "hi", node: "node:00000000000000000000000001", harness: "claude-code", model: "deepseek-flash", effort: null, created_at: "2026-11-05T00:00:00.000Z", repo: { provider: "node_local", node: "node:00000000000000000000000001", name: "scratch" } }],
      summary: [],
      tree: [],
      gitRepo: [],
      appendCp: [[]],
      promptPending: [],
      jobRefused: [1, "fixture"],
      endUnstarted: ["fixture"],
      nodeRemoved: ["node:00000000000000000000000001"],
      append: ["node:00000000000000000000000001", []],
      nextCommand: [],
      page: [0, 10],
      seqByEid: ["cp/x/y"],
      decide: ["device:00000000000000000000000001", { request_id: "r1", decision: "allow", client_request_id: "c1" }],
      cancel: ["device:00000000000000000000000001", "c2"],
      message: ["device:00000000000000000000000001", { client_request_id: "c3", text: "next" }],
    },
  },
  SwarmDO: {
    name: "swarm:00000000000000000000000001",
    calls: {
      init: [{ root: "session:00000000000000000000000001" }],
      coord: ["session:00000000000000000000000001", "call-1", "agents.status", {}],
      spawn: [{}, "call-2", {}],
      agentsStatus: [{}],
      agentsCatalog: [{}],
      agentsWait: [{}, {}],
      agentsInbox: [{}, {}],
      agentsCancel: [{}, {}],
      agentsSend: [{}, "call-3", {}],
      publish: [{}, "call-4", { topic: "t", kind: "note", text: "x" }],
      topicSubscribe: [{}, {}],
      agentsPing: [{}, {}],
      boardList: [{}],
      boardWrite: [{}, "call-5", {}],
      a2aCall: [{}, "call-6", {}],
      a2aReply: [{}, {}],
      kill: ["root", "user", { kind: "user" }],
      progress: ["session:00000000000000000000000001", [], 0],
      view: [],
      boardView: [],
      isLive: ["session:00000000000000000000000001"],
      rootStatus: [],
      lease: ["node:00000000000000000000000001", { tokens: 10, nanousd: 10 }, { tokens: 0, nanousd: 0 }],
      conversationOf: ["session:00000000000000000000000001"],
      stopConversation: [{ kind: "user", device: "device:00000000000000000000000001" }, false],
    },
  },
  TaskBoardDO: {
    name: "board:00000000000000000000000001",
    calls: {
      view: [],
      contractVersions: [["c"]],
      write: ["root", { op: "add", task: "t1", title: "T", files: [] }, null],
    },
  },
  TopicDO: {
    name: "topic:00000000000000000000000001:t",
    calls: { subscribe: ["root", "session:00000000000000000000000001"], publish: ["root", "msg-1"], subscribers: [] },
  },
  RepoDO: {
    name: "repo:default:fixture",
    calls: { receivePack: [], createRepo: [{ name: "fixture" }], setMirror: [{ url: "https://github.com/o/r.git" }], view: [], mirrorJobs: [], mirrorDone: [{ id: "m1" }] },
  },
};

const FILES: Record<string, string> = {
  UserDO: "user-do.ts",
  RegistryDO: "registry-do.ts",
  SessionDO: "session-do.ts",
  SwarmDO: "swarm-do.ts",
  TaskBoardDO: "board-do.ts",
  TopicDO: "topic-do.ts",
  RepoDO: "repo-do.ts",
};
const SKIP = new Set(["constructor", "alarm", "fetch", "webSocketClose", "webSocketMessage", "webSocketError"]);

/** Public methods as written in the class source (two-space indent, no private/protected/static). */
function publicMethods(file: string): string[] {
  const src = readFileSync(join(import.meta.dirname, "../src", file), "utf8");
  return [...new Set([...src.matchAll(/^ {2}(?:async )?([a-zA-Z][a-zA-Z0-9_]*)\(/gm)].map((m) => m[1]!))].filter((m) => !SKIP.has(m));
}

describe("repl-capture (real workerd)", () => {
  let d: Deployment;
  before(async () => {
    d = await deployment("local", 1);
  });
  after(async () => {
    await d?.stop();
  });

  test("repl-capture: no repl_pending row survives any public method of any class", async () => {
    let entries = 0;
    for (const [cls, fx] of Object.entries(FIXTURES)) {
      const missing = publicMethods(FILES[cls]!).filter((m) => !(m in fx.calls));
      assert.deepEqual(missing, [], `${cls} methods without a fixture`);
      for (const [method, args] of Object.entries(fx.calls)) {
        await call(d, cls, fx.name, method, args);
        const pending = await call(d, cls, fx.name, "__pending", []);
        assert.equal(pending.result, 0, `${cls}.${method} left repl_pending rows`);
      }
      const log = await call(d, cls, fx.name, "__query", ["SELECT count(*) AS n FROM repl_log"]);
      entries += log.result[0].n;
    }
    assert.ok(entries > 5, `fixtures produced ${entries} entries`);
    for (const cls of Object.keys(FIXTURES)) {
      for (const f of sqliteFiles(d, cls)) {
        const n = (readDb(f).prepare("SELECT count(*) AS n FROM repl_pending").get() as { n: number }).n;
        assert.equal(n, 0, `${f}`);
      }
    }
  });

  test("repl-capture: insert, update and delete of every captured table of every class appear in the next entry", async () => {
    for (const [cls, fx] of Object.entries(FIXTURES)) {
      const q0 = await call(d, cls, fx.name, "__query", ["SELECT m.name AS t, p.name AS c, p.type AS ty, p.pk AS pk, p.\"notnull\" AS nn FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' AND m.name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY m.name, p.cid"]);
        assert.equal(q0.error, null, `${cls}: ${q0.error}`);
      const cols = q0.result as { t: string; c: string; ty: string; pk: number; nn: number }[];
      const tables = new Map<string, typeof cols>();
      for (const c of cols) tables.set(c.t, [...(tables.get(c.t) ?? []), c]);
      const captured = [...tables.keys()].filter((t) => !t.startsWith("_cf_") && !t.startsWith("sqlite_") && !(LOCAL as Record<string, string[]>)[cls]!.includes(t));
      for (const t of captured) {
        const tc = tables.get(t)!;
        const val = (c: (typeof tc)[number]) => (c.pk ? (c.ty.toUpperCase().includes("INT") ? "424242" : "'repl-capture-key'") : c.nn ? (c.ty.toUpperCase().includes("INT") ? "1" : "'x'") : "NULL");
        const keyWhere = tc.filter((c) => c.pk).map((c) => `"${c.c}" = ${val(c)}`).join(" AND ");
        const firstNonKey = tc.find((c) => !c.pk);
        const ins = await call(d, cls, fx.name, "__sql", [[`INSERT INTO "${t}"(${tc.map((c) => `"${c.c}"`).join(", ")}) VALUES (${tc.map(val).join(", ")})`], null, false]);
        assert.equal(ins.error, null, `${cls}.${t} insert: ${ins.error}`);
        assert.ok(ins.result.at(-1).changes.some((c: { t: string; op: string }) => c.t === t && c.op === "put"), `${cls}.${t} insert captured`);
        const upd = await call(d, cls, fx.name, "__sql", [[`UPDATE "${t}" SET "${(firstNonKey ?? tc[0]!).c}" = "${(firstNonKey ?? tc[0]!).c}" WHERE ${keyWhere}`], null, false]);
        assert.ok(upd.result.at(-1).changes.some((c: { t: string; op: string }) => c.t === t && c.op === "put"), `${cls}.${t} update captured`);
        const del = await call(d, cls, fx.name, "__sql", [[`DELETE FROM "${t}" WHERE ${keyWhere}`], null, false]);
        assert.ok(del.result.at(-1).changes.some((c: { t: string; op: string }) => c.t === t && c.op === "del"), `${cls}.${t} delete captured`);
      }
    }
  });

  test("repl-capture: a non-resendable method's sentinel argument is in no repl_log.cmds row", async () => {
    const minted = await call(d, "UserDO", "user:default", "mintA2aToken", ["https://a2a.example/sentinel-endpoint"]);
    assert.equal(minted.error, null);
    const token = minted.result.token as string;
    const sentinel = "SENTINEL-not-in-the-log-7f3a";
    for (const [cls, methods] of Object.entries(NON_RESENDABLE)) {
      const fx = FIXTURES[cls]!;
      for (const m of methods) if (publicMethods(FILES[cls]!).includes(m)) await call(d, cls, fx.name, m, [sentinel, sentinel, sentinel]);
    }
    const nonResendable = new Set(Object.values(NON_RESENDABLE).flat());
    for (const cls of Object.keys(FIXTURES)) {
      for (const f of sqliteFiles(d, cls)) {
        const db = readDb(f);
        const rows = db.prepare("SELECT cmds, changes FROM repl_log").all() as { cmds: string; changes: string }[];
        const q = db.prepare("SELECT entry FROM repl_quarantine").all() as { entry: string }[];
        for (const r of rows) {
          for (const c of JSON.parse(r.cmds) as Record<string, unknown>[]) {
            if (!nonResendable.has(String(c.method))) continue;
            assert.equal(c.resend, false, `${f}: ${String(c.method)} is stored resendable`);
            assert.ok(!("args" in c), `${f}: ${String(c.method)} stores its arguments`);
            const { key: _key, ...rest } = c;
            assert.ok(!JSON.stringify(rest).includes(sentinel), `${f}: ${String(c.method)} stores the sentinel outside its key`);
          }
          assert.ok(!r.cmds.includes(token) && !r.changes.includes(token), `${f}: the minted token is in the log`);
        }
        for (const r of q) assert.ok(!r.entry.includes(token));
      }
    }
    const mint = (await call(d, "UserDO", "user:default", "__query", ["SELECT cmds FROM repl_log WHERE cmds LIKE '%mintA2aToken%'"])).result as { cmds: string }[];
    assert.ok(mint.length >= 1 && JSON.parse(mint[0]!.cmds)[0].resend === false, "mintA2aToken is stored as args_sha256 only");
  });
});

