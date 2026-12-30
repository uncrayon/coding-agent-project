import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { attach, call, conf, converged, deployment, post, repl, role, SECRET, TEST_SET, until, type Deployment } from "./repl-stack.ts";

const TOPIC = "TopicDO";
const NODE = "node:00000000000000000000000001";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const rpc = (d: Deployment, cls: string, name: string, op: string, body: unknown = {}) => call(d, cls, name, "replRpc", [op, { name, body }]);
const logIds = async (d: Deployment, name: string) =>
  ((await call(d, TOPIC, name, "__query", ["SELECT payload FROM log WHERE op = 'publish'"])).result as { payload: string }[]).map((r) => JSON.parse(r.payload).message_id as string);

function count(ids: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const id of ids) m.set(id, (m.get(id) ?? 0) + 1);
  return m;
}

async function relay(): Promise<{ url: string; proc: ChildProcess; gate(open: boolean): Promise<void> }> {
  const proc = spawn(process.execPath, [join(import.meta.dirname, "../../../scripts/egress-relay.mjs"), "--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise<number>((resolve) => createInterface({ input: proc.stdout! }).on("line", (l) => l.startsWith("RELAY ") && resolve(Number(l.slice(6)))));
  const url = `http://127.0.0.1:${port}`;
  return { url, proc, gate: async (open) => void (await post(`${url}/__gate`, { open })) };
}

async function topic(ds: Deployment[], name: string, o: Parameters<typeof attach>[3] = {}): Promise<void> {
  const r = await call(ds[0]!, TOPIC, name, "subscribe", ["root", "session:00000000000000000000000001"]);
  assert.equal(r.error, null);
  await attach(ds, TOPIC, name, o);
  await converged(ds, TOPIC, name);
}

async function publishOn(d: Deployment, name: string, ids: string[]): Promise<string[]> {
  const acked = [];
  for (const id of ids) if (!(await call(d, TOPIC, name, "publish", ["agent", id])).error) acked.push(id);
  return acked;
}

describe("repl-promote (real workerd)", () => {
  let L: Deployment;
  let R1: Deployment;
  let R2: Deployment;
  let gate: Awaited<ReturnType<typeof relay>>;
  before(async () => {
    gate = await relay();
    L = await deployment("local", 1, { ALETHIO_OUTBOUND_VIA: gate.url });
    R1 = await deployment("cf", 2);
    R2 = await deployment("celld", 3);
  });
  after(async () => {
    for (const d of [L, R1, R2]) await d?.stop();
    gate?.proc.kill();
  });

  test("repl-promote: push hand-off under load: 0 acked writes lost, old primary acks 0 after, write pause printed", async () => {
    const name = "topic:00000000000000000000000700:handoff";
    await topic([L, R1, R2], name);
    const before = await role(R2, TOPIC, name);
    const baseBefore = (await call(R2, TOPIC, name, "__query", ["SELECT value FROM repl_state WHERE key = 'base'"])).result;
    const acks: { id: string; cp: string; at: number }[] = [];
    let stop = false;
    let n = 0;
    const clients = Array.from({ length: 6 }, async () => {
      while (!stop) {
        const id = `w${n++}`;
        for (let tries = 0; tries < 200; tries++) {
          const d = tries % 2 === 0 ? L : R1;
          const r = await call(d, TOPIC, name, "publish", ["agent", id]);
          if (!r.error) {
            acks.push({ id, cp: d.cp, at: Date.now() });
            break;
          }
          await sleep(10);
        }
      }
    });
    await sleep(400);
    assert.equal((await rpc(L, TOPIC, name, "handoff", { target: "cf", go: true })).error, null);
    await until("cf to assume", async () => (await role(R1, TOPIC, name)).role === "primary");
    const handedAt = Date.now();
    await sleep(400);
    stop = true;
    await Promise.all(clients);
    await converged([L, R1, R2], TOPIC, name);
    const onR1 = count(await logIds(R1, name));
    for (const a of acks) assert.equal(onR1.get(a.id), 1, `acked ${a.id} on ${a.cp} is in cf once`);
    const lastL = Math.max(...acks.filter((a) => a.cp === "local").map((a) => a.at));
    const firstR1 = Math.min(...acks.filter((a) => a.cp === "cf").map((a) => a.at));
    assert.ok(lastL <= firstR1, "the old primary acked nothing after the new one took a write");
    assert.ok(lastL <= handedAt);
    assert.equal((await role(L, TOPIC, name)).role, "replica");
    const third = await role(R2, TOPIC, name);
    assert.equal(third.primary, "cf", "the third replica follows the new primary");
    const base = (await call(R2, TOPIC, name, "__query", ["SELECT value FROM repl_state WHERE key = 'base'"])).result;
    assert.equal(before.role, "replica");
    assert.deepEqual(base, baseBefore, "the third replica followed without a new snapshot");
    console.log(`OBSERVE write_pause_ms: ${firstR1 - lastL} (${acks.length} acked writes)`);
  });

  test("repl-promote: pull hand-off (target reachable only one way) completes", async () => {
    const name = "topic:00000000000000000000000701:pull";
    await topic([L, R1], name, { unreachable: [["local", "cf"]] });
    await publishOn(L, name, ["p1", "p2"]);
    await converged([L, R1], TOPIC, name);
    await rpc(L, TOPIC, name, "handoff", { target: "cf", go: true });
    await until("cf to pull and take over", async () => (await role(R1, TOPIC, name)).role === "primary");
    assert.deepEqual(await publishOn(R1, name, ["p3"]), ["p3"]);
    await converged([L, R1], TOPIC, name);
    const l = await role(L, TOPIC, name);
    assert.equal(l.role, "replica");
    assert.equal(l.primary, "cf");
    assert.equal(l.epoch, 34);
    assert.deepEqual([...count(await logIds(L, name)).keys()].sort(), ["p1", "p2", "p3"]);
  });

  test("repl-promote: force with the old primary's outbound gated: every write it acked while gated is in the new primary once after the gate opens", async () => {
    const name = "topic:00000000000000000000000702:force";
    await topic([L, R1, R2], name);
    await gate.gate(false);
    let ackedOnL: string[];
    try {
      ackedOnL = await publishOn(L, name, Array.from({ length: 10 }, (_, i) => `g${i}`));
      assert.equal(ackedOnL.length, 10, "the gated primary keeps acking");
      const forced = await rpc(R1, TOPIC, name, "force");
      assert.equal(forced.result.ok, true, JSON.stringify(forced));
      assert.deepEqual(await publishOn(R1, name, ["n1", "n2"]), ["n1", "n2"]);
    } finally {
      await gate.gate(true);
    }
    await until("the deposed primary to re-send its parked writes", async () => {
      const l = await role(L, TOPIC, name);
      const q = await rpc(L, TOPIC, name, "quarantine");
      return l.role === "replica" && q.result.parked === 0;
    }, 30_000);
    await converged([L, R1, R2], TOPIC, name);
    const onR1 = count(await logIds(R1, name));
    for (const id of [...ackedOnL!, "n1", "n2"]) assert.equal(onR1.get(id), 1, `${id} once in cf`);
  });

  test("repl-promote: parked entries are re-sent by command and a node's own Gap resend of the same events lands once", async () => {
    const name = "session:00000000000000000000000703";
    const init = { session: name, device: "device:00000000000000000000000001", prompt: "hi", node: NODE, harness: "claude-code", model: "deepseek-flash", effort: null, created_at: new Date().toISOString(), repo: { provider: "node_local", node: NODE, name: "scratch" } };
    assert.equal((await call(L, "SessionDO", name, "init", [init])).error, null);
    const ev = (i: number) => ({ v: 1, eid: `${NODE}/ev_${String(i).padStart(4, "0")}`, ts: new Date().toISOString(), actor: { kind: "node", node: NODE }, causation_id: null, node_seq: i, type: "status", payload: { state: "running" } });
    const append = (d: Deployment, from: number, to: number) => call(d, "SessionDO", name, "append", [NODE, Array.from({ length: to - from + 1 }, (_, k) => ev(from + k))]);
    const first = await append(L, 1, 2);
    assert.equal(first.result?.ok, true, JSON.stringify(first));
    await attach([L, R1, R2], "SessionDO", name);
    await converged([L, R1, R2], "SessionDO", name);
    await gate.gate(false);
    try {
      const second = await append(L, 3, 4);
      assert.equal(second.result?.ok, true, JSON.stringify(second));
      assert.equal((await append(L, 5, 6)).result?.ok, true);
      const forced = await rpc(R1, "SessionDO", name, "force");
      assert.equal(forced.result?.ok, true, JSON.stringify(forced).slice(0, 300));
      const gapResend = await append(R1, 3, 4);
      assert.equal(gapResend.result?.ok, true, `the node re-sends its batch to the new primary itself: ${JSON.stringify(gapResend).slice(0, 300)}`);
    } finally {
      await gate.gate(true);
    }
    await until("the parked batches to be re-sent", async () => (await role(L, "SessionDO", name)).role === "replica" && (await rpc(L, "SessionDO", name, "quarantine")).result.parked === 0, 30_000);
    await converged([L, R1, R2], "SessionDO", name);
    const eids = ((await call(R1, "SessionDO", name, "__query", ["SELECT eid FROM events WHERE origin != 'cp'"])).result as { eid: string }[]).map((r) => r.eid);
    const c = count(eids);
    for (let i = 1; i <= 6; i++) assert.equal(c.get(ev(i).eid), 1, `event ${i} once`);
    const outcomes = (await call(L, "SessionDO", name, "__query", ["SELECT outcome FROM repl_quarantine WHERE outcome IN ('applied', 'already_present')"])).result.map((r: { outcome: string }) => r.outcome);
    assert.ok(outcomes.includes("already_present") && outcomes.includes("applied"), JSON.stringify(outcomes));
  });

  test("repl-promote: a parked removal ends only a session still live on that machine on the new primary", async () => {
    const other = "node:00000000000000000000000002";
    const names = { live: "session:00000000000000000000000710", done: "session:00000000000000000000000711", moved: "session:00000000000000000000000712" };
    const ev = (on: string, i: number, state: string) => ({ v: 1, eid: `${on}/ev_${state}_${i}`, ts: new Date().toISOString(), actor: { kind: "node", node: on }, causation_id: null, node_seq: i, type: "status", payload: { state } });
    const append = async (name: string, on: string, ...states: [number, string][]) => (await call(R1, "SessionDO", name, "append", [on, states.map(([i, state]) => ev(on, i, state))])).result;
    const statuses = async (name: string) => ((await call(R1, "SessionDO", name, "__query", ["SELECT payload FROM events WHERE type = 'status' ORDER BY seq"])).result as { payload: string }[]).map((r) => JSON.parse(r.payload).state as string);
    for (const name of Object.values(names)) {
      const init = { session: name, device: "device:00000000000000000000000001", prompt: "hi", node: NODE, harness: "claude-code", model: "deepseek-flash", effort: null, created_at: new Date().toISOString(), repo: { provider: "node_local", node: NODE, name: "scratch" } };
      assert.equal((await call(L, "SessionDO", name, "init", [init])).error, null);
      await attach([L, R1], "SessionDO", name);
      await converged([L, R1], "SessionDO", name);
    }
    await gate.gate(false);
    try {
      for (const name of Object.values(names)) {
        assert.equal((await call(L, "SessionDO", name, "nodeRemoved", [NODE])).error, null);
        assert.equal((await rpc(R1, "SessionDO", name, "force")).result?.ok, true);
      }
      assert.equal((await append(names.done, NODE, [1, "running"], [2, "done"]))?.ok, true);
      // As an offline move would have, before the machine was removed there.
      const move = `UPDATE meta SET value = json_set(value, '$.node', '${other}') WHERE key = 'info'`;
      assert.equal((await call(R1, "SessionDO", names.moved, "__sql", [[move], null, false])).error, null);
      assert.equal((await append(names.moved, other, [1, "running"]))?.ok, true);
    } finally {
      await gate.gate(true);
    }
    for (const name of Object.values(names))
      await until(`${name}'s removal to be re-sent`, async () => (await role(L, "SessionDO", name)).role === "replica" && (await rpc(L, "SessionDO", name, "quarantine")).result.parked === 0, 30_000);
    assert.deepEqual(await statuses(names.live), ["queued", "failed"]);
    assert.deepEqual(await statuses(names.done), ["queued", "running", "done"]);
    assert.deepEqual(await statuses(names.moved), ["queued", "running"]);
    assert.equal((await append(names.moved, other, [2, "done"]))?.ok, true, "the machine it moved to is still heard");
  });

  test("repl-promote: a parked end of an unstarted session ends only one still unstarted on the new primary", async () => {
    const names = { queued: "session:00000000000000000000000720", done: "session:00000000000000000000000721" };
    const ev = (i: number, state: string) => ({ v: 1, eid: `${NODE}/ev_${state}_${i}`, ts: new Date().toISOString(), actor: { kind: "node", node: NODE }, causation_id: null, node_seq: i, type: "status", payload: { state } });
    const statuses = async (name: string) => ((await call(R1, "SessionDO", name, "__query", ["SELECT payload FROM events WHERE type = 'status' ORDER BY seq"])).result as { payload: string }[]).map((r) => JSON.parse(r.payload).state as string);
    for (const name of Object.values(names)) {
      const init = { session: name, device: "device:00000000000000000000000001", prompt: "hi", node: NODE, harness: "claude-code", model: "deepseek-flash", effort: null, created_at: new Date().toISOString(), repo: { provider: "node_local", node: NODE, name: "scratch" } };
      assert.equal((await call(L, "SessionDO", name, "init", [init])).error, null);
      await attach([L, R1], "SessionDO", name);
      await converged([L, R1], "SessionDO", name);
    }
    await gate.gate(false);
    try {
      for (const name of Object.values(names)) {
        assert.equal((await call(L, "SessionDO", name, "endUnstarted", ["cancelled", "stopped"])).error, null);
        assert.equal((await rpc(R1, "SessionDO", name, "force")).result?.ok, true);
      }
      assert.equal((await call(R1, "SessionDO", names.done, "append", [NODE, [ev(1, "running"), ev(2, "done")]])).result?.ok, true);
    } finally {
      await gate.gate(true);
    }
    for (const name of Object.values(names))
      await until(`${name}'s end to be re-sent`, async () => (await role(L, "SessionDO", name)).role === "replica" && (await rpc(L, "SessionDO", name, "quarantine")).result.parked === 0, 30_000);
    assert.deepEqual(await statuses(names.queued), ["queued", "cancelled"]);
    assert.deepEqual(await statuses(names.done), ["queued", "running", "done"]);
  });

  test("repl-promote: settings true, false, true survives force-promotion and a repeated resend lands once", async () => {
    const cls = "UserDO";
    const name = "user:settings-resend";
    const settings = (value: boolean) => ({ approvals_from_phone_only: value });
    assert.deepEqual(await call(L, cls, name, "putSettings", [settings(false)]), { result: settings(false), error: null });
    await attach([L, R1], cls, name);
    await converged([L, R1], cls, name);
    assert.deepEqual(await call(L, cls, name, "putSettings", [settings(true)]), { result: settings(true), error: null });
    await converged([L, R1], cls, name);
    assert.deepEqual(await call(L, cls, name, "putSettings", [settings(false)]), { result: settings(false), error: null });
    await converged([L, R1], cls, name);

    await gate.gate(false);
    try {
      assert.deepEqual(await call(L, cls, name, "putSettings", [settings(true)]), { result: settings(true), error: null });
      assert.deepEqual((await call(R1, cls, name, "settings")).result, settings(false), "the last write is isolated on the old primary");
      assert.equal((await rpc(R1, cls, name, "force")).result.ok, true);
      await until("the settings write to be parked", async () => (await rpc(L, cls, name, "quarantine")).result.parked > 0);
    } finally {
      await gate.gate(true);
    }
    await until("the parked settings write to be re-sent", async () => (await role(L, cls, name)).role === "replica" && (await rpc(L, cls, name, "quarantine")).result.parked === 0);
    await converged([L, R1], cls, name);
    for (const d of [L, R1]) assert.deepEqual((await call(d, cls, name, "settings")).result, settings(true), `${d.cp} keeps the final true write`);

    const parked = (await call(L, cls, name, "__query", ["SELECT entry, outcome FROM repl_quarantine WHERE json_extract(entry, '$.cmds[0].method') = 'putSettings'"])).result;
    assert.equal(parked.length, 1);
    assert.equal(parked[0].outcome, "applied", "an earlier true is a different write");
    const cmd = JSON.parse(parked[0].entry).cmds[0];
    const before = (await role(R1, cls, name)).tip;
    assert.deepEqual(await repl(R1, cls, name, "resend", { set: TEST_SET, cmd }), { status: 200, body: { ok: true, outcome: "already_present" } });
    assert.deepEqual((await role(R1, cls, name)).tip, before, "resending the same write adds no log entry");
  });

  const skill = (body: string) => ({ kind: "skill", name: "resend", description: "resend", body, files: [] });
  const device = "device:00000000000000000000000001";
  type Mutation = { method: string; args: unknown[] };
  const cases: { label: string; cls: string; name: string; setup: Mutation[]; history: Mutation[]; parked: Mutation; query: string; expected: unknown }[] = [
    {
      label: "registry put", cls: "RegistryDO", name: "registry:resend-put",
      setup: [{ method: "put", args: [skill("base"), device] }],
      history: [{ method: "put", args: [skill("A"), device] }, { method: "put", args: [skill("B"), device] }],
      parked: { method: "put", args: [skill("A"), device] },
      query: "SELECT json_extract(body, '$.body') AS body FROM revisions ORDER BY version DESC LIMIT 1", expected: [{ body: "A" }],
    },
    {
      label: "registry remove", cls: "RegistryDO", name: "registry:resend-remove",
      setup: [{ method: "put", args: [skill("A"), device] }],
      history: [{ method: "remove", args: ["skill", "resend", device] }, { method: "put", args: [skill("A"), device] }],
      parked: { method: "remove", args: ["skill", "resend", device] },
      query: "SELECT op FROM revisions ORDER BY version DESC LIMIT 1", expected: [{ op: "delete" }],
    },
    {
      label: "repo trunk", cls: "RepoDO", name: "repo:default:resend-trunk",
      setup: [{ method: "createRepo", args: ["resend-trunk", "base"] }],
      history: [{ method: "createRepo", args: ["resend-trunk", "main"] }, { method: "createRepo", args: ["resend-trunk", "other"] }],
      parked: { method: "createRepo", args: ["resend-trunk", "main"] },
      query: "SELECT value FROM settings WHERE key = 'trunk'", expected: [{ value: "main" }],
    },
    {
      label: "repo mirror", cls: "RepoDO", name: "repo:default:resend-mirror",
      setup: [{ method: "createRepo", args: ["resend-mirror", "main"] }],
      history: [{ method: "setMirror", args: [{ url: "https://github.com/alethio/resend.git" }] }, { method: "setMirror", args: [null] }],
      parked: { method: "setMirror", args: [{ url: "https://github.com/alethio/resend.git" }] },
      query: "SELECT json_extract(value, '$.url') AS url FROM settings WHERE key = 'mirror'", expected: [{ url: "https://github.com/alethio/resend.git" }],
    },
    {
      label: "topic subscription", cls: TOPIC, name: "topic:00000000000000000000000720:resend",
      setup: [{ method: "subscribe", args: ["root", "session:00000000000000000000000001"] }],
      history: [{ method: "subscribe", args: ["root", "session:00000000000000000000000002"] }, { method: "subscribe", args: ["root", "session:00000000000000000000000003"] }],
      parked: { method: "subscribe", args: ["root", "session:00000000000000000000000002"] },
      query: "SELECT session FROM subscribers WHERE agent = 'root'", expected: [{ session: "session:00000000000000000000000002" }],
    },
    {
      label: "board write without call id", cls: "TaskBoardDO", name: "board:00000000000000000000000721",
      setup: [{ method: "write", args: ["root", { op: "decide", key: "choice", text: "base" }, null] }],
      history: [{ method: "write", args: ["root", { op: "decide", key: "choice", text: "A" }, null] }, { method: "write", args: ["root", { op: "decide", key: "choice", text: "B" }, null] }],
      parked: { method: "write", args: ["root", { op: "decide", key: "choice", text: "A" }, null] },
      query: "SELECT text FROM decisions WHERE key = 'choice'", expected: [{ text: "A" }],
    },
    {
      label: "token revocation after a new mint", cls: "UserDO", name: "user:resend-revoke",
      setup: [{ method: "mintA2aToken", args: ["https://a2a.example/resend"] }],
      history: [{ method: "revokeA2aTokens", args: ["https://a2a.example/resend"] }, { method: "mintA2aToken", args: ["https://a2a.example/resend"] }],
      parked: { method: "revokeA2aTokens", args: ["https://a2a.example/resend"] },
      query: "SELECT count(*) AS n FROM a2a_tokens WHERE revoked_at IS NULL", expected: [{ n: 0 }],
    },
  ];
  for (const c of cases) test(`repl-promote: ${c.label} keeps distinct writes and deduplicates genuine resends`, async () => {
    const mutate = async (m: Mutation) => {
      const r = await call(L, c.cls, c.name, m.method, m.args);
      assert.equal(r.error, null, JSON.stringify(r));
      assert.ok(!r.result?.error, JSON.stringify(r));
    };
    for (const m of c.setup) await mutate(m);
    await attach([L, R1], c.cls, c.name);
    await converged([L, R1], c.cls, c.name);
    for (const m of c.history) {
      await mutate(m);
      await converged([L, R1], c.cls, c.name);
    }
    await gate.gate(false);
    try {
      await mutate(c.parked);
      assert.equal((await rpc(R1, c.cls, c.name, "force")).result.ok, true);
      await until(`${c.label} to be parked`, async () => (await rpc(L, c.cls, c.name, "quarantine")).result.parked > 0);
    } finally {
      await gate.gate(true);
    }
    await until(`${c.label} to be re-sent`, async () => (await role(L, c.cls, c.name)).role === "replica" && (await rpc(L, c.cls, c.name, "quarantine")).result.parked === 0);
    await converged([L, R1], c.cls, c.name);
    for (const d of [L, R1]) assert.deepEqual((await call(d, c.cls, c.name, "__query", [c.query])).result, c.expected, `${d.cp}: ${c.label}`);
    const rows = (await call(L, c.cls, c.name, "__query", ["SELECT entry, outcome FROM repl_quarantine WHERE outcome = 'applied'"])).result;
    assert.equal(rows.length, 1, "the isolated write was applied");
    const cmd = JSON.parse(rows[0].entry).cmds[0];
    const before = (await role(R1, c.cls, c.name)).tip;
    assert.deepEqual(await repl(R1, c.cls, c.name, "resend", { set: TEST_SET, cmd }), { status: 200, body: { ok: true, outcome: "already_present" } });
    assert.deepEqual((await role(R1, c.cls, c.name)).tip, before);
  });

  test("repl-promote: a parked mintA2aToken is listed not_resendable and never sent", async () => {
    const name = "user:default";
    assert.equal((await call(L, "UserDO", name, "mintA2aToken", ["https://a2a.example/before"])).error, null);
    await attach([L, R1, R2], "UserDO", name);
    await converged([L, R1, R2], "UserDO", name);
    for (const d of [R1, R2]) assert.equal((await role(d, "UserDO", name)).role, "replica");
    // L acks the mint alone before cf forces: only L's outbound is gated, so once cf is primary it
    // can tell L at any moment, and a write sent to L after the force may already be refused.
    await gate.gate(false);
    let token = "";
    try {
      const minted = await call(L, "UserDO", name, "mintA2aToken", ["https://a2a.example/parked"]);
      assert.equal(minted.error, null);
      token = minted.result.token;
      const forced = await rpc(R1, "UserDO", name, "force");
      assert.equal(forced.result.ok, true, JSON.stringify(forced).slice(0, 400));
    } finally {
      await gate.gate(true);
    }
    await until("the deposed UserDO to follow cf", async () => (await role(L, "UserDO", name)).role === "replica", 30_000);
    const q = await rpc(L, "UserDO", name, "quarantine");
    assert.deepEqual(q.result.not_resendable, [{ method: "mintA2aToken", key: "https://a2a.example/parked" }]);
    const rows = (await call(R1, "UserDO", name, "__query", ["SELECT endpoint FROM a2a_tokens"])).result as { endpoint: string }[];
    assert.ok(!rows.some((r) => r.endpoint === "https://a2a.example/parked"), "the token was not re-issued on cf");
    const log = (await call(R1, "UserDO", name, "__query", ["SELECT cmds FROM repl_log"])).result as { cmds: string }[];
    assert.ok(!log.some((r) => r.cmds.includes(token)));
  });

  test("repl-promote: a parked receivePack is listed not_resendable and never sent", async () => {
    const name = "repo:default:parked";
    await call(L, "RepoDO", name, "__sql", [["INSERT INTO meta(key, value) VALUES ('repo', 'parked')"], null, false]);
    await attach([L, R1, R2], "RepoDO", name);
    await converged([L, R1, R2], "RepoDO", name);
    await gate.gate(false);
    try {
      const sealed = { method: "receivePack", key: "pack-1", args_sha256: "a".repeat(64), resend: false };
      assert.equal((await call(L, "RepoDO", name, "__sql", [["INSERT INTO meta(key, value) VALUES ('pushed', 'pack-1')"], sealed, false])).error, null);
      assert.equal((await rpc(R1, "RepoDO", name, "force")).result.ok, true);
    } finally {
      await gate.gate(true);
    }
    await until("the deposed RepoDO to follow cf", async () => (await role(L, "RepoDO", name)).role === "replica", 30_000);
    assert.deepEqual((await rpc(L, "RepoDO", name, "quarantine")).result.not_resendable, [{ method: "receivePack", key: "pack-1" }]);
    const pushed = (await call(R1, "RepoDO", name, "__query", ["SELECT value FROM meta WHERE key = 'pushed'"])).result;
    assert.equal(pushed.length, 0);
  });

  test("repl-promote: board claim during the force is never acked, parked unacked, and the retry on cf claims once", async () => {
    const name = "board:00000000000000000000000705";
    await call(L, "TaskBoardDO", name, "write", ["root", { op: "add", task: "t1", title: "T", files: [] }, null]);
    await attach([L, R1, R2], "TaskBoardDO", name);
    await converged([L, R1, R2], "TaskBoardDO", name);
    const write = ["root", { op: "claim", task: "t1", expect_version: null }, null, "hc_01J00000000000000000000705"];
    await gate.gate(false);
    let outcome;
    try {
      outcome = (await call(L, "TaskBoardDO", name, "write", write)).result;
      assert.equal((await rpc(R1, "TaskBoardDO", name, "force")).result.ok, true);
    } finally {
      await gate.gate(true);
    }
    assert.equal(outcome.error?.error, "unknown_outcome", "never acked: the caller retries");
    await until("the deposed board to follow cf", async () => (await role(L, "TaskBoardDO", name)).role === "replica", 30_000);
    const q = (await call(L, "TaskBoardDO", name, "__query", ["SELECT outcome FROM repl_quarantine WHERE entry LIKE '%claim%'"])).result;
    assert.deepEqual(q, [{ outcome: "unacked" }]);
    assert.equal((await rpc(L, "TaskBoardDO", name, "quarantine")).result.parked, 0);
    const before = (await call(R1, "TaskBoardDO", name, "__query", ["SELECT claimed_by FROM tasks WHERE id = 't1'"])).result[0];
    assert.equal(before.claimed_by, null, "the unacked claim is not on cf");
    assert.equal((await call(R1, "TaskBoardDO", name, "write", write)).result.ok, true, "the retry with the same call id lands on cf");
    const after = (await call(R1, "TaskBoardDO", name, "__query", ["SELECT claimed_by FROM tasks WHERE id = 't1'"])).result;
    assert.deepEqual(after, [{ claimed_by: "root" }]);
  });

  test("repl-promote: board__claim through SwarmDO.coord during the force answers unknown_outcome, and the hub's retry on cf claims once", async () => {
    const root = "session:00000000000000000000000709";
    const [swarmName, boardName] = ["swarm:00000000000000000000000709", "board:00000000000000000000000709"];
    const limits = { budget: { tokens: null, nanousd: null, wall_ms: 3_600_000 }, max_depth: 2, max_fanout: 8, max_agents: 16, max_pair_rounds: 20, max_turns: 8, send_back_rounds: 1, stuck_after_ms: 300_000, coordination_budget_pct: 10 };
    const init = { root, node: NODE, harness: "claude-code", model: "m", effort: null, limits, floor: "none", registry: { items: [] }, origin: "human", endpoint: null, servers: [], device: "device:00000000000000000000000001", context_window: null };
    assert.equal((await call(L, "SwarmDO", swarmName, "init", [init])).error, null);
    assert.equal((await call(L, "TaskBoardDO", boardName, "write", ["root", { op: "add", task: "t1", title: "T", files: [] }, null])).error, null);
    for (const [cls, n] of [["SwarmDO", swarmName], ["TaskBoardDO", boardName]] as const) {
      await attach([L, R1, R2], cls, n);
      await converged([L, R1, R2], cls, n);
    }
    const coord = (d: Deployment) => call(d, "SwarmDO", swarmName, "coord", [root, "hc_01J00000000000000000000709", "board__claim", { task: "t1" }, null]);
    await gate.gate(false);
    let first;
    try {
      first = (await coord(L)).result;
      for (const [cls, n] of [["SwarmDO", swarmName], ["TaskBoardDO", boardName]] as const) assert.equal((await rpc(R1, cls, n, "force")).result.ok, true);
    } finally {
      await gate.gate(true);
    }
    assert.equal(first.code, "unknown_outcome", JSON.stringify(first));
    for (const [cls, n] of [["SwarmDO", swarmName], ["TaskBoardDO", boardName]] as const) {
      await until(`the deposed ${cls} to follow cf`, async () => (await role(L, cls, n)).role === "replica", 30_000);
      const q = (await call(L, cls, n, "__query", ["SELECT outcome FROM repl_quarantine WHERE entry LIKE '%claim%'"])).result as { outcome: string }[];
      assert.ok(q.every((r) => r.outcome === "unacked"), `${cls} parks the claim unacked, never re-sent: ${JSON.stringify(q)}`);
    }
    const retry = (await coord(R1)).result;
    assert.equal(retry.ok, true, JSON.stringify(retry));
    const held = (await call(R1, "TaskBoardDO", boardName, "__query", ["SELECT claimed_by FROM tasks WHERE id = 't1'"])).result;
    assert.deepEqual(held, [{ claimed_by: "root" }]);
    assert.equal((await coord(R1)).result.text, retry.text, "a second retry answers the stored reply");
  });

  test("repl-promote: double force: one primary, loser's writes re-sent", async () => {
    const name = "topic:00000000000000000000000706:double";
    // cf and celld cannot reach each other until both have forced and taken writes, so both forces
    // start from the same epoch: otherwise the second force can see the first's epoch and mint above it.
    await topic([L, R1, R2], name, { unreachable: [["cf", "celld"], ["celld", "cf"]] });
    const acked: string[] = [];
    L.wd.proc.kill("SIGSTOP");
    try {
      const [f1, f2] = await Promise.all([rpc(R1, TOPIC, name, "force"), rpc(R2, TOPIC, name, "force")]);
      assert.equal(f1.result.ok && f2.result.ok, true);
      assert.notEqual(f1.result.epoch, f2.result.epoch, "tagged epochs never tie");
      const a = await publishOn(R1, name, ["d1", "d2"]);
      const b = await publishOn(R2, name, ["d3"]);
      assert.deepEqual([a, b], [["d1", "d2"], ["d3"]], "both forced primaries take writes while partitioned");
      acked.push(...a, ...b);
    } finally {
      // Resumed before the heal: a paused peer holds every round of the other two for the 15 s send timeout.
      L.wd.proc.kill("SIGCONT");
    }
    for (const d of [R1, R2]) assert.equal((await call(d, TOPIC, name, "replRpc", ["attach", { name, body: conf(name, [L, R1, R2]) }])).error, null);
    await until("one primary", async () => {
      const rs = await Promise.all([R1, R2].map((d) => role(d, TOPIC, name)));
      return rs.filter((r) => r.role === "primary").length === 1 && rs.every((r) => r.epoch === 35) ? true : null;
    }, 30_000);
    await until("the loser's writes to be re-sent", async () => (await rpc(R1, TOPIC, name, "quarantine")).result.parked === 0 && (await role(R1, TOPIC, name)).role === "replica", 30_000);
    await converged([L, R1, R2], TOPIC, name, 40_000);
    const ids = count(await logIds(R2, name));
    for (const id of acked) assert.equal(ids.get(id), 1, `${id} once`);
    assert.equal((await role(R2, TOPIC, name)).role, "primary");
  });

  test("repl-promote: a resend without a command is refused 400, not a crash", async () => {
    const r = await post(`${R2.url}/repl/TopicDO/${encodeURIComponent("topic:00000000000000000000000706:double")}/resend`, { from: "cf", entry: { seq: 1, epoch: 35 } }, { authorization: `Bearer ${SECRET}` });
    assert.deepEqual([r.status, r.body], [400, { error: "bad_request" }]);
  });

  test("repl-promote: onPromoted re-kicks a SessionDO's node delivery", async () => {
    const name = "session:00000000000000000000000707";
    const init = { session: name, device: "device:00000000000000000000000001", prompt: "hi", node: NODE, harness: "claude-code", model: "deepseek-flash", effort: null, created_at: new Date().toISOString(), repo: { provider: "node_local", node: NODE, name: "scratch" } };
    await call(L, "SessionDO", name, "init", [init]);
    await attach([L, R1], "SessionDO", name);
    await converged([L, R1], "SessionDO", name);
    const replicaMeta = (await call(R1, "SessionDO", name, "__query", ["SELECT key FROM local_meta"])).result.map((r: { key: string }) => r.key);
    assert.ok(!replicaMeta.includes("kicked_seq") && !replicaMeta.includes("backoff_ms"), "a replica delivers nothing");
    await rpc(L, "SessionDO", name, "handoff", { target: "cf", go: true });
    await until("cf to assume", async () => (await role(R1, "SessionDO", name)).role === "primary");
    await until("cf's SessionDO to kick its node", async () => {
      const keys = (await call(R1, "SessionDO", name, "__query", ["SELECT key FROM local_meta"])).result.map((r: { key: string }) => r.key);
      return keys.includes("kicked_seq") || keys.includes("backoff_ms") ? true : null;
    }, 10_000);
    const epochs = (await call(R1, "SessionDO", name, "__query", ["SELECT payload FROM events WHERE type = 'epoch' ORDER BY seq"])).result.map((r: { payload: string }) => JSON.parse(r.payload));
    assert.deepEqual(epochs.at(-1), { epoch: 34, primary: "cf", mode: "handoff", previous: 17 }, "the session log shows the hand-off");
  });

  test("repl-promote: a replica answers writes 409 read_only", async () => {
    const name = "session:00000000000000000000000707";
    const r = await call(L, "SessionDO", name, "append", [NODE, []]);
    assert.match(String(r.error), /read only: read_only/);
    assert.equal((await call(L, "UserDO", "user:default", "replRole", [])).result, "replica");
  });

  test("repl-promote: third replica follows the new primary after hand-off with no snapshot, and re-bootstraps after a force that cut its tip", async () => {
    const name = "topic:00000000000000000000000708:third";
    await topic([L, R1, R2], name);
    // Killed, not stopped: a stopped cf still holds local's ships in its socket buffers and applies them on SIGCONT.
    await R1.wd.kill("SIGKILL");
    let ahead: string[] = [];
    try {
      ahead = await publishOn(L, name, ["t1", "t2", "t3"]);
      await until("celld to run ahead of cf", async () => ((await role(R2, TOPIC, name)).tip.seq >= (await role(L, TOPIC, name)).tip.seq ? true : null));
      L.wd.proc.kill("SIGSTOP");
    } finally {
      await R1.restart();
    }
    try {
      assert.ok((await role(R1, TOPIC, name)).tip.seq < (await role(R2, TOPIC, name)).tip.seq, "cf is behind celld when it forces");
      const before = (await call(R2, TOPIC, name, "__query", ["SELECT value FROM repl_state WHERE key = 'base'"])).result;
      assert.equal((await rpc(R1, TOPIC, name, "force")).result.ok, true);
      await converged([R1, R2], TOPIC, name);
      const after = (await call(R2, TOPIC, name, "__query", ["SELECT value FROM repl_state WHERE key = 'base'"])).result;
      assert.notDeepEqual(after, before, "celld held entries past the force point and re-bootstrapped");
      assert.equal((await role(R2, TOPIC, name)).primary, "cf");
    } finally {
      L.wd.proc.kill("SIGCONT");
    }
    await until("local's parked writes to land on cf", async () => (await role(L, TOPIC, name)).role === "replica" && (await rpc(L, TOPIC, name, "quarantine")).result.parked === 0, 30_000);
    await converged([L, R1, R2], TOPIC, name);
    const ids = count(await logIds(R1, name));
    for (const id of ahead) assert.equal(ids.get(id), 1);
  });
});
