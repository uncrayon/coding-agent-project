import assert from "node:assert/strict";
import { test } from "node:test";
import type { Event, SessionId } from "../src/index.ts";
import { emptyView, pendingApprovals, reduceSession, type SessionView } from "../src/index.ts";
import { approval, approvalRequest, checkpoint, chunk, ev, mcpCall, modelCall, opening, REQ1, REQ2, SESSION, status, tool, toolResult } from "./events.ts";

const fold = (events: Event[], from: SessionView = emptyView(SESSION as SessionId)) => events.reduce(reduceSession, from);

test("opening events give a running session titled by the prompt's first line", () => {
  const v = fold(opening());
  assert.equal(v.state, "running");
  assert.equal(v.title, "create hello.txt containing hi");
  assert.equal(v.last_seq, 5);
  assert.deepEqual(v.blocks.map((b) => b.kind), ["prompt"]);
});

test("replaying a prefix is a no-op", () => {
  const log = [...opening(), chunk(6, "answer", "ok"), tool(7, "t1", "create", { title: "Write" })];
  const once = fold(log);
  const again = fold(log.slice(0, 4), once);
  assert.equal(again, once);
});

test("patch before create is kept and folded when create arrives", () => {
  const v = fold([...opening(), tool(6, "t1", "patch", { status: "in_progress" }), tool(7, "t1", "create", { title: "Write hello.txt", kind: "edit", status: "pending" })]);
  assert.deepEqual(v.tool_calls["t1" as never], { tool_call_id: "t1", created: true, first_seq: 6, title: "Write hello.txt", kind: "edit", status: "in_progress" });
  assert.equal(v.blocks.filter((b) => b.kind === "tool").length, 1);
});

test("tool result patches the card in place", () => {
  const v = fold([...opening(), tool(6, "t1", "create", { title: "Write" }), toolResult(7, "t1", "completed")]);
  assert.equal(v.tool_calls["t1" as never]?.status, "completed");
  assert.equal(v.tool_calls["t1" as never]?.title, "Write");
});

test("thought and answer chunks coalesce separately", () => {
  const v = fold([...opening(), chunk(6, "thought", "a"), chunk(7, "thought", "b"), chunk(8, "answer", "c"), chunk(9, "answer", "d"), chunk(10, "thought", "e")]);
  assert.deepEqual(
    v.blocks.filter((b) => b.kind === "message"),
    [
      { kind: "message", channel: "thought", seqs: [6, 7], text: "ab" },
      { kind: "message", channel: "answer", seqs: [8, 9], text: "cd" },
      { kind: "message", channel: "thought", seqs: [10, 10], text: "e" },
    ],
  );
});

test("approval clears waiting only when none pending", () => {
  const base = [...opening(), tool(6, "t1", "create"), approvalRequest(7, REQ1, "t1"), approvalRequest(8, REQ2, "t1")];
  assert.equal(fold(base).state, "awaiting_approval");
  const one = fold([...base, approval(9, REQ1)]);
  assert.equal(one.state, "awaiting_approval");
  assert.equal(pendingApprovals(one).length, 1);
  const both = fold([...base, approval(9, REQ1), approval(10, REQ2, "reject")]);
  assert.equal(both.state, "running");
  assert.equal(both.approvals[REQ2 as never]?.decision?.option_id, "reject");
});

test("terminal closes pending approvals", () => {
  const v = fold([...opening(), approvalRequest(6, REQ1, "t1"), ev(7, "cancel_request", {}, { actor: "user" }), status(8, "cancelled", { stop_reason: "cancelled" })]);
  assert.equal(v.state, "cancelled");
  assert.equal(v.cancel_requested, true);
  assert.equal(v.approvals[REQ1 as never]?.closed, "session_ended");
  assert.equal(pendingApprovals(v).length, 0);
});

test("workspace before status done is applied", () => {
  const v = fold([...opening(), checkpoint(6), status(7, "done", { stop_reason: "end_turn" })]);
  assert.equal(v.state, "done");
  assert.equal(v.checkpoints.length, 1);
  assert.equal(v.late_events, 0);
});

test("events after a terminal state are counted as late and not applied", () => {
  const v = fold([...opening(), status(6, "done"), chunk(7, "answer", "late")]);
  assert.equal(v.late_events, 1);
  assert.equal(v.last_seq, 7);
  assert.equal(v.blocks.some((b) => b.kind === "message"), false);
});

test("unknown type is counted and ignored", () => {
  const before = fold(opening());
  const v = reduceSession(before, ev(6, "spawn", { child: "x" }, { actor: "node" }));
  assert.equal(v.unknown_events, 1);
  assert.equal(v.last_seq, 6);
  assert.deepEqual({ ...v, unknown_events: 0, last_seq: 5 }, before);
});

test("envelope v2 is counted and ignored", () => {
  const v = fold([...opening(), ev(6, "message_chunk", { channel: "answer", text: "x", parts: 1, meta: [null] }, { actor: "agent", v: 2 })]);
  assert.equal(v.unknown_events, 1);
  assert.equal(v.blocks.some((b) => b.kind === "message"), false);
});

test("usage keeps the latest report", () => {
  const usage = (seq: number, used: number) => ev(seq, "usage", { used, size: 200000, served_model: "deepseek-flash", harness_cost: null, raw: {} }, { actor: "agent" });
  const v = fold([...opening(), usage(6, 10), usage(7, 20)]);
  assert.equal(v.usage?.used, 20);
});

test("spend sums nanousd and tokens", () => {
  const v = fold([...opening(), modelCall(6, { nanousd: 100, input: 10, output: 2 }), modelCall(7, { nanousd: 50, input: 5, output: 1 })]);
  assert.deepEqual(v.spend, { source: "gateway", calls: 2, priced_calls: 2, partial_calls: 0, nanousd: 150, input_tokens: 15, output_tokens: 3 });
});

test("unpriced call counts in calls not priced_calls", () => {
  const v = fold([...opening(), modelCall(6, { nanousd: null, input: 10, output: 2 }), modelCall(7, { nanousd: 7, input: 1, output: 1, partial: true })]);
  assert.equal(v.spend.calls, 2);
  assert.equal(v.spend.priced_calls, 1);
  assert.equal(v.spend.partial_calls, 1);
  assert.equal(v.spend.nanousd, 7);
});

test("rejected calls count zero nanousd", () => {
  const v = fold([...opening(), modelCall(6, { outcome: "rejected_revoked" })]);
  assert.equal(v.spend.calls, 1);
  assert.equal(v.spend.nanousd, 0);
});

test("model_call after terminal is counted in spend and late_events", () => {
  const v = fold([...opening(), status(6, "done"), modelCall(7, { nanousd: 9, input: 1, output: 1 })]);
  assert.equal(v.state, "done");
  assert.equal(v.late_events, 1);
  assert.equal(v.spend.nanousd, 9);
});

test("mcp_call outcomes fold into ok denied failed", () => {
  const v = fold([...opening(), mcpCall(6, "ok"), mcpCall(7, "denied"), mcpCall(8, "timeout"), mcpCall(9, "ok")]);
  assert.deepEqual(v.mcp_calls, { ok: 2, denied: 1, failed: 1 });
});
