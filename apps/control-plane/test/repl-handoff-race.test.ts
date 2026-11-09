// A push hand-off's `assume` reply and the new primary's first ship leave the target together: the
// target kicks its own alarm the moment it assumes. When the ship reaches the draining source first,
// the source must still take it for the hand-off it asked for. Read as a higher epoch from a rival,
// it deposes the object, which then re-snapshots and shows as a replica only a step late (the
// 26-object hand-off took a second assume step on a loaded machine). Every message here is delivered
// by hand, so the order is the test's, not the scheduler's.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CpId, CpLink, CpMember, Epoch, SetId } from "@alethio/protocol";
import type { ReplObject } from "../src/repl/object.ts";
import type { Net, Reply } from "../src/repl/outbound.ts";
import { simObject } from "../src/repl/sim.ts";
import { Replicator } from "../src/repl/transport.ts";

const NAME = "topic:00000000000000000000000001:race";
const STEPS = [["CREATE TABLE events(seq INTEGER PRIMARY KEY, eid TEXT NOT NULL)"]];
const SET = `set_${"0".repeat(25)}1` as SetId;
const members: CpMember[] = [
  { cp: "local" as CpId, index: 1 as CpMember["index"], url: "mem://local", sync: false },
  { cp: "cf" as CpId, index: 2 as CpMember["index"], url: "mem://cf", sync: true },
];
const links: CpLink[] = members.flatMap((f) => members.filter((t) => t !== f).map((t) => ({ from: f.cp, to: t.cp, url: t.url, checked_at: "2026-11-08T00:00:00.000Z" })));
const sameTip = (a: ReplObject, b: ReplObject) => a.tip().seq === b.tip().seq && a.tip().sha === b.tip().sha;
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/** Requests go straight to the other side's `rpc`, as `/repl/*` does; replies to `assume` wait for `gate`. */
class Wire {
  readonly peers = new Map<string, Replicator>();
  readonly delivered: string[] = [];
  gate: Promise<void> | null = null;

  net(from: CpId): Net {
    return {
      send: async (url, path, body): Promise<Reply> => {
        const [, , , rawName, op] = path.split("/");
        this.delivered.push(`${from}->${url.slice("mem://".length)} ${op}`);
        const out = await this.peers.get(url)!.rpc(op!, { name: decodeURIComponent(rawName!), body: JSON.parse(JSON.stringify(body)) });
        const failed = out as { status?: unknown; error?: unknown };
        const reply: Reply = typeof failed.status === "number" && "error" in failed ? { status: failed.status, body: failed.error } : { status: 200, body: JSON.parse(JSON.stringify(out)) };
        if (op === "assume") await this.gate;
        return reply;
      },
    };
  }
}

test("repl-handoff-race: the new primary's ship arriving before the assume reply is the hand-off, not a deposition", async () => {
  const wire = new Wire();
  const side = (m: CpMember) => {
    const obj = simObject("TopicDO", { cp: m.cp, index: m.index, url: m.url }, STEPS);
    const repl = new Replicator(obj, wire.net(m.cp), { tickMs: 200, secret: null, schedule: () => {} });
    wire.peers.set(m.url, repl);
    obj.store.tx(() => obj.attach({ name: NAME as never, set: SET, primary: "local" as CpId, userEpoch: 17 as Epoch, members, links }));
    return { obj, repl };
  };
  const L = side(members[0]!);
  const R = side(members[1]!);
  const demoted: { to: CpId; deposed: boolean }[] = [];
  L.obj.onDemoted = (to, deposed) => demoted.push({ to, deposed });

  L.obj.store.tx(() => {
    L.obj.sql.exec("INSERT INTO events(seq, eid) VALUES (1, 'e1')");
    L.obj.commit({ method: "append", args: { eid: "e1" }, key: "e1" });
  });
  for (let i = 0; i < 5 && !sameTip(L.obj, R.obj); i++) await L.repl.tick();
  assert.equal(R.obj.view().role, "replica", "cf holds the object before the hand-off");
  assert.ok(sameTip(L.obj, R.obj));

  let release!: () => void;
  wire.gate = new Promise<void>((r) => (release = r));
  const before = wire.delivered.length;
  assert.deepEqual(await L.repl.rpc("handoff", { body: { target: "cf", go: true } }), { ok: true, state: L.repl.state() });
  const draining = L.repl.tick();
  for (let i = 0; i < 50 && R.obj.view().role !== "primary"; i++) await flush();
  assert.equal(R.obj.view().role, "primary", "cf assumed; its reply to local is held");
  assert.equal(L.obj.view().role, "draining", "local has not heard yet");

  const shipping = R.repl.tick();
  await flush();
  release();
  await Promise.all([draining, shipping]);

  assert.equal(L.obj.view().role, "replica");
  assert.deepEqual(demoted, [{ to: "cf", deposed: false }], "local handed over; it was never deposed");
  assert.ok(!wire.delivered.slice(before).includes("cf->local import"), "and never re-snapshotted");
  assert.deepEqual(L.obj.parked(), []);
  assert.ok(sameTip(L.obj, R.obj), "and follows cf's log");
});
