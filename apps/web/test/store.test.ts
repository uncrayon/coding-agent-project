import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionId } from "@alethio/protocol";
import { ingest, initialStream, openStream, streamUrl, type SocketLike, type StreamState } from "../src/store.ts";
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

function harness() {
  const sockets: FakeSocket[] = [];
  const states: StreamState[] = [];
  const stream = openStream(SESSION as SessionId, (s) => states.push(s), {
    url: streamUrl("U", { protocol: "http:", host: "h:1" }),
    open: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    backoff: () => 0,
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
  const s = ingest(initialStream(SESSION as SessionId), frame([wire(1, "spawn", { child: "c" }, { actor: "node" })]));
  assert.deepEqual(s.raw.map((r) => [r.type, r.unknown]), [["spawn", true]]);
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
