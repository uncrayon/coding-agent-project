import { emptyView, pendingApprovals, reduceSession, type Event, type SessionId, type SessionView } from "@alethio/protocol";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approval, approvalRequest, chunk, ev, opening, REQ1, REQ2, SESSION, status, tool } from "../../../packages/protocol/ts/test/events.ts";
import { EMPTY, step, type Fold } from "../src/summary.ts";

/** Folds `events` through the SessionDO's summary and through reduceSession, comparing after each one. */
function agree(events: Event[]): void {
  let fold: Fold = EMPTY;
  let view: SessionView = emptyView(SESSION as SessionId);
  for (const e of events) {
    fold = step(fold, e);
    view = reduceSession(view, e);
    const at = `after seq ${e.seq} (${e.type})`;
    assert.equal(fold.state ?? "queued", view.state, `state ${at}`);
    assert.equal(fold.title, view.title, `title ${at}`);
    assert.equal(fold.pending.length, pendingApprovals(view).length, `pending ${at}`);
    assert.equal(fold.last_seq, view.last_seq, `last_seq ${at}`);
  }
}

describe("summary", () => {
  test("summary agrees with reduceSession through an allowed turn", () => {
    agree([...opening(), chunk(6, "thought", "plan"), tool(7, "t1", "create"), approvalRequest(8, REQ1, "t1"), approval(9, REQ1), status(10, "done", { stop_reason: "end_turn" })]);
  });

  test("summary agrees with reduceSession with two pending approvals and a cancel", () => {
    agree([
      ...opening(),
      tool(6, "t1", "create"),
      approvalRequest(7, REQ1, "t1"),
      tool(8, "t2", "create"),
      approvalRequest(9, REQ2, "t2"),
      approval(10, REQ1),
      ev(11, "cancel_request", {}, { actor: "user" }),
      status(12, "cancelled", { stop_reason: "cancelled" }),
      approval(13, REQ2),
    ]);
  });

  test("summary agrees with reduceSession on replays, unknown types and envelope v2", () => {
    const log = [...opening(), ev(6, "teleport", { child: "x" }), ev(7, "message_chunk", { channel: "answer", text: "x", parts: 1, meta: [null] }, { actor: "agent", v: 2 })];
    agree([...log, ...opening(), status(8, "failed", { detail: "node restarted mid-turn" })]);
  });
});
