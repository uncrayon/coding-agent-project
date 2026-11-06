// An object M3 code left behind, woken by M4 code (docs/M4-PLAN.md §5 U3): the SessionDO's delivery
// cursors move from `meta` to the deployment-local `local_meta` with their values, and nothing else
// changes. The test turns live objects into their M3 form while workerd is stopped (every M4 table
// dropped, `schema_version` rewound to M3's, the cursors written into `meta` as M3 kept them).
import type { NodeId, NodeSeq, SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeNode } from "../dev/fake-node.ts";
import { createSession, events, freePort, paired, readSqlite, stack, until, writeSqlite, type Paired, type Stack } from "./lib.ts";

const PORT = await freePort();
const M4_TABLES = ["repl_log", "repl_pending", "repl_state", "repl_quarantine", "local_meta", "epochs"];
const CURSORS = "('kicked_seq', 'pushed_seq', 'backoff_ms')";
const M3_SESSION_VERSION = "2";
const chunk = (text: string) => ({ type: "message_chunk" as const, payload: { channel: "answer", text, parts: 1, meta: [null] } });

describe("m3-upgrade", () => {
  let s: Stack;
  let p: Paired;
  let fake: FakeNode;
  let session: SessionId;
  let before_: { events: unknown[]; meta: unknown[]; summaries: unknown[] };
  const sessionSql = (q: string) => s.sql("SessionDO", q);
  const localMeta = () => Object.fromEntries(sessionSql(`SELECT key, value FROM local_meta WHERE key IN ${CURSORS}`).map((r) => [r.key, r.value]));

  before(async () => {
    s = await stack(PORT);
    p = await paired(s);
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello();
    session = (await createSession(s, p, "crq-m3-upgrade")) as SessionId;
    fake.ack(await fake.job(session));
    await fake.emit(session, [
      { type: "status", payload: { state: "starting" } },
      { type: "status", payload: { state: "running" } },
      ...["one", "two", "three", "four", "five"].map(chunk),
    ]);
    await until("the summary of ten events", () => s.sql("UserDO", "SELECT last_seq FROM sessions")[0]?.last_seq === 10);
    fake.close();
    await s.wd.kill();
    writeSqlite(
      s.data,
      "SessionDO",
      [
        ...M4_TABLES.map((t) => `DROP TABLE ${t}`),
        `UPDATE meta SET value = '${M3_SESSION_VERSION}' WHERE key = 'schema_version'`,
        `DELETE FROM meta WHERE key IN ${CURSORS}`,
        "INSERT INTO meta(key, value) VALUES ('kicked_seq', '7'), ('pushed_seq', '5'), ('backoff_ms', '800')",
      ],
      "SELECT 1 FROM sqlite_master WHERE name = 'events'",
    );
    writeSqlite(s.data, "UserDO", M4_TABLES.map((t) => `DROP TABLE ${t}`), "SELECT 1 FROM sqlite_master WHERE name = 'create_requests'");
    before_ = {
      events: sessionSql("SELECT * FROM events ORDER BY seq"),
      meta: sessionSql(`SELECT key, value FROM meta WHERE key NOT IN ${CURSORS} AND key != 'schema_version' ORDER BY key`),
      summaries: s.sql("UserDO", "SELECT * FROM sessions ORDER BY session"),
    };
    assert.equal(sessionSql("SELECT name FROM sqlite_master WHERE name = 'local_meta'").length, 0, "the object is in its M3 form");
    await s.restart();
    fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await fake.hello();
    await events(s, p, session);
  });
  after(async () => {
    fake.close();
    await s.stop();
  });

  test("M3 meta cursors move to local_meta with their values", () => {
    assert.deepEqual(localMeta(), { kicked_seq: "7", pushed_seq: "5", backoff_ms: "800" });
    assert.deepEqual(sessionSql(`SELECT key FROM meta WHERE key IN ${CURSORS}`), []);
    assert.equal(sessionSql("SELECT value FROM meta WHERE key = 'schema_version'")[0]?.value, String(Number(M3_SESSION_VERSION) + 1));
  });

  test("events and summary unchanged", () => {
    assert.deepEqual(sessionSql("SELECT * FROM events ORDER BY seq"), before_.events);
    assert.deepEqual(sessionSql(`SELECT key, value FROM meta WHERE key NOT IN ${CURSORS} AND key != 'schema_version' ORDER BY key`), before_.meta);
    assert.deepEqual(s.sql("UserDO", "SELECT * FROM sessions ORDER BY session"), before_.summaries);
  });

  test("next kick resumes from the M3 kicked_seq", async () => {
    const sixth = await fake.batch(session, [{ ...fake.event(session, chunk("six")), node_seq: 8 as NodeSeq }]);
    assert.equal(sixth.t, "ack", "the node's next event after its seven");
    await until("the summary push of seq 11", () => localMeta().pushed_seq === "11");
    assert.equal(localMeta().kicked_seq, "7", "no command after seq 7, so nothing was kicked again");
    const cancel = await s.api(`/api/sessions/${session.slice("session:".length)}/cancel`, { cookie: p.cookie, body: { client_request_id: "crq-m3-cancel" } });
    assert.equal(cancel.status, 200);
    const job = await fake.job(session);
    assert.equal(job.body.kind, "cancel");
    assert.equal(job.seq, cancel.body.seq);
    await until("kicked_seq past the cancel", () => Number(localMeta().kicked_seq) >= cancel.body.seq);
  });
});
