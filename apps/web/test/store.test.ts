import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionId } from "@alethio/protocol";
import { backoffMs, endedReason, ingest, initialStream, MAX_ATTEMPTS, openStream, streamUrl, type SocketLike, type StreamState } from "../src/store.ts";
import { chunk, opening, SESSION, wire } from "../../../packages/protocol/ts/test/events.ts";

const frame = (events: unknown[]) => JSON.stringify({ t: "events", events });
const asWire = (e: object) => JSON.parse(JSON.stringify(e));

class FakeSocket implements SocketLike {
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  close() {
    this.closed = true;
  }
}

function harness(backoff: (n: number) => number = () => 0) {
  const sockets: FakeSocket[] = [];
  const states: StreamState[] = [];
  const stream = openStream(SESSION as SessionId, (s) => states.push(s), {
    url: streamUrl("U", { protocol: "http:", host: "h:1" }),
    open: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    backoff,
  });
  return { sockets, states, stream, last: () => states.at(-1)! };
}

const tick = () => new Promise((r) => setTimeout(r, 1));

test("a frame folds into the view and one raw row per event", () => {
  const s = ingest(initialStream(SESSION as SessionId), frame(opening().map(asWire)));
  assert.equal(s.view.state, "running");
  assert.deepEqual(s.raw.map((r) => [r.seq, r.type]), [[1, "epoch"], [2, "prompt"], [3, "status"], [4, "status"], [5, "status"]]);
});

test("overlapping frames after a reconnect add no duplicate rows", () => {
  const all = [...opening(), chunk(6, "answer", "x")].map(asWire);
  const once = ingest(initialStream(SESSION as SessionId), frame(all.slice(0, 4)));
  const twice = ingest(once, frame(all));
  assert.deepEqual(twice.raw.map((r) => r.seq), [1, 2, 3, 4, 5, 6]);
});

test("an unknown event type shows its original type in the raw rows", () => {
  const s = ingest(initialStream(SESSION as SessionId), frame([wire(1, "teleport", { child: "c" }, { actor: "node" })]));
  assert.deepEqual(s.raw.map((r) => [r.type, r.unknown]), [["teleport", true]]);
  assert.equal(s.view.unknown_events, 1);
});

test("a malformed frame sets an error and keeps the view", () => {
  const start = initialStream(SESSION as SessionId);
  const s = ingest(start, "{");
  assert.equal(s.view, start.view);
  assert.match(s.error ?? "", /bad stream frame/);
});

test("reconnect resumes after the last applied seq and counts one reconnect", async () => {
  const h = harness();
  assert.equal(h.sockets[0]!.url, "ws://h:1/api/sessions/U/stream?after=0");
  h.sockets[0]!.onopen!({});
  h.sockets[0]!.onmessage!({ data: frame(opening().map(asWire)) });
  assert.equal(h.last().conn, "live");
  h.sockets[0]!.onclose!({});
  assert.equal(h.last().conn, "reconnecting");
  await tick();
  assert.equal(h.sockets[1]!.url, "ws://h:1/api/sessions/U/stream?after=5");
  h.sockets[1]!.onclose!({});
  await tick();
  h.sockets[2]!.onopen!({});
  assert.deepEqual([h.last().conn, h.last().reconnects], ["live", 1]);
  h.stream.close();
  assert.equal(h.sockets[2]!.closed, true);
  assert.equal(h.last().conn, "closed");
});

test("close 4404 ends without retry", async () => {
  const h = harness();
  h.sockets[0]!.onopen!({});
  h.sockets[0]!.onclose!({ code: 4404 });
  await tick();
  assert.equal(endedReason(h.last().conn), "not_found");
  assert.equal(h.sockets.length, 1);
  h.stream.retry();
  await tick();
  assert.equal(h.sockets.length, 1, "retry does nothing for not_found");
});

test("close 4401 routes to pairing", async () => {
  const h = harness();
  h.sockets[0]!.onclose!({ code: 4401 });
  await tick();
  assert.equal(endedReason(h.last().conn), "unauthorized", "the app routes unauthorized to the pairing screen");
  assert.equal(h.sockets.length, 1);
});

test("close 4403 ends forbidden", async () => {
  const h = harness();
  h.sockets[0]!.onclose!({ code: 4403 });
  await tick();
  assert.equal(endedReason(h.last().conn), "forbidden");
});

test("close 1006 retries with backoff capped at 30 s", async () => {
  const delays: number[] = [];
  const h = harness((n) => {
    delays.push(backoffMs(n, () => 0.5));
    return 0;
  });
  for (let i = 0; i < 8; i++) {
    h.sockets[i]!.onclose!({ code: 1006 });
    assert.equal(h.last().conn, "reconnecting");
    await tick();
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  for (let n = 0; n < 40; n++) {
    assert.ok(backoffMs(n, () => 0) >= 0.8 * Math.min(30000, 1000 * 2 ** n));
    assert.ok(backoffMs(n, () => 1) <= 1.2 * 30000, "jitter stays within 20 % of the 30 s cap");
  }
  h.sockets[8]!.onopen!({});
  h.sockets[8]!.onclose!({ code: 1006 });
  await tick();
  assert.equal(delays.at(-1), 1000, "a live socket resets the backoff");
});

test("ten failed attempts end unreachable", async () => {
  const h = harness();
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    h.sockets[i]!.onclose!({ code: 1006 });
    await tick();
  }
  assert.equal(MAX_ATTEMPTS, 10);
  assert.equal(endedReason(h.last().conn), "unreachable");
  assert.equal(h.sockets.length, 10, "no eleventh attempt");
});

test("retry button restarts", async () => {
  const h = harness();
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    h.sockets[i]!.onclose!({ code: 1006 });
    await tick();
  }
  h.stream.retry();
  assert.equal(h.last().conn, "connecting");
  assert.equal(h.sockets.length, 11);
  h.sockets[10]!.onopen!({});
  assert.equal(h.last().conn, "live");
  assert.equal(h.last().attempts, 0);
});
