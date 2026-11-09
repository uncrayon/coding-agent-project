import type { EventsPage } from "@alethio/protocol";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ingest, initialStream, openStream, type StreamState } from "../src/store.ts";
import { PAGE_LIMIT, pollSocket, transport, type Page } from "../src/transport.ts";
import { chunk, opening, SESSION } from "../../../packages/protocol/ts/test/events.ts";
import type { SessionId } from "@alethio/protocol";
import { wireOf } from "./pwa.ts";

const URL_AT = (after: number) => `ws://localhost/api/sessions/U/stream?after=${after}`;
const until = async (ok: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
};

/** `n` events for one session, seq 1..n, as the events route would page them. */
function server(n: number) {
  const all = wireOf([...opening(), ...Array.from({ length: Math.max(0, n - 5) }, (_, i) => chunk(6 + i, "answer", `w${i}`))]).slice(0, n);
  const asked: { after: number; at: number }[] = [];
  let drop = false;
  return {
    all,
    asked,
    dropNext() {
      drop = true;
    },
    append(text: string) {
      all.push(...wireOf([chunk(all.length + 1, "answer", text)]));
    },
    fetchPage: async (after: number): Promise<Page> => {
      asked.push({ after, at: Date.now() });
      if (drop) {
        drop = false;
        return { close: 1006 };
      }
      const events = all.filter((e) => (e.seq as number) > after).slice(0, PAGE_LIMIT);
      return { events, last_seq: all.length } as unknown as EventsPage;
    },
  };
}

test("pollSocket delivers each events page as one stream frame", async () => {
  const srv = server(7);
  const frames: string[] = [];
  let opened = 0;
  const sock = pollSocket(URL_AT(0), 50, srv.fetchPage);
  sock.onopen = () => opened++;
  sock.onmessage = (m) => frames.push(m.data as string);
  await until(() => frames.length === 1);
  const state = ingest(initialStream(SESSION as SessionId), frames[0]!);
  assert.equal(opened, 1);
  assert.equal(JSON.parse(frames[0]!).t, "events");
  assert.deepEqual(state.raw.map((r) => r.seq), [1, 2, 3, 4, 5, 6, 7], "the frame parses as a stream frame");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(frames.length, 1, "an empty page sends no frame");
  sock.close();
});

test("pollSocket fetches a full page's successor at once", async () => {
  const srv = server(PAGE_LIMIT * 2 + 3);
  const frames: string[] = [];
  const sock = pollSocket(URL_AT(0), 10_000, srv.fetchPage);
  sock.onmessage = (m) => frames.push(m.data as string);
  await until(() => frames.length === 3, 1000);
  assert.deepEqual(frames.map((f) => JSON.parse(f).events.length), [PAGE_LIMIT, PAGE_LIMIT, 3]);
  assert.deepEqual(srv.asked.map((a) => a.after), [0, PAGE_LIMIT, PAGE_LIMIT * 2], "no wait after a full page; the 10 s wait only after the short one");
  sock.close();
});

test("pollSocket resumes after last_seq without gaps or duplicates", async () => {
  const srv = server(9);
  const states: StreamState[] = [];
  const opens: string[] = [];
  const stream = openStream(SESSION as SessionId, (s) => states.push(s), {
    url: (after) => URL_AT(after),
    open: (url) => {
      opens.push(url);
      return pollSocket(url, 20, srv.fetchPage);
    },
    backoff: () => 0,
  });
  await until(() => states.at(-1)?.view.last_seq === 9);
  srv.append("later");
  await until(() => states.at(-1)?.view.last_seq === 10);
  srv.dropNext();
  srv.append("after the drop");
  await until(() => states.at(-1)?.view.last_seq === 11);
  assert.deepEqual(opens, [URL_AT(0), URL_AT(10)], "the reconnect starts after the last delivered seq");
  assert.deepEqual(states.at(-1)!.raw.map((r) => r.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(states.at(-1)!.reconnects, 1);
  stream.close();
});

test("pollSocket stops on close", async () => {
  const srv = server(3);
  const sock = pollSocket(URL_AT(0), 10, srv.fetchPage);
  let frames = 0;
  sock.onmessage = () => frames++;
  await until(() => srv.asked.length >= 2);
  sock.close();
  const n = srv.asked.length;
  srv.append("x");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(srv.asked.length, n, "no page is asked for after close");
  assert.equal(frames, 1);
});

test("pollSocket ends with the page's close code, as the stream would", async () => {
  const closes: (number | undefined)[] = [];
  const sock = pollSocket(URL_AT(0), 10, async () => ({ close: 4401 }));
  sock.onclose = (e) => closes.push(e.code);
  await until(() => closes.length === 1);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(closes, [4401]);
});

test("the desktop transport is chosen only under cp:", () => {
  assert.equal(transport({ protocol: "cp:" }), "desktop");
  for (const protocol of ["http:", "https:", "tauri:", "file:", "cp"]) assert.equal(transport({ protocol }), "browser", protocol);
});
