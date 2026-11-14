import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ids, ParseError, parseCpToNode, parseEvent, parseNodeToCp } from "../src/index.ts";

const fixture = (path: string) => readFileSync(new URL(`../../fixtures/${path}`, import.meta.url), "utf8");

test("a standalone welcome carries explicit budget support while older welcomes remain valid", () => {
  const legacy = parseCpToNode(fixture("valid/cp_to_node.welcome/canonical.json"));
  assert.ok(legacy.ok && legacy.value.t === "welcome");
  assert.equal(legacy.value.budget_leases, undefined);
  const negotiated = parseCpToNode(fixture("valid/cp_to_node.welcome/standalone-budget-leases.json"));
  assert.ok(negotiated.ok && negotiated.value.t === "welcome");
  assert.equal(negotiated.value.cp, undefined);
  assert.equal(negotiated.value.budget_leases, true);
  assert.equal(parseCpToNode(fixture("invalid/cp_to_node.welcome/budget-leases-string@malformed.json")).ok, false);
});

test("a future event type parses as unknown and keeps its payload", () => {
  const r = parseEvent(fixture("valid/event.unknown/future-type.json"));
  assert.ok(r.ok);
  assert.equal(r.value.type, "unknown");
  assert.deepEqual(r.value.payload, { original_type: "teleport", original_payload: { child: "session:01JC2G7Q8M3X9K4T5V6W7Y8Z9A" } });
});

test("unknown keys are dropped from the parsed value", () => {
  const r = parseEvent(fixture("valid/event.prompt/unknown-keys-dropped.json"));
  assert.ok(r.ok);
  assert.equal("future_field" in r.value, false);
  assert.deepEqual(r.value.payload, { text: "create hello.txt containing hi" });
});

test("a node may not send an approval", () => {
  const r = parseNodeToCp(fixture("invalid/node_to_cp.events/node-sends-approval@forbidden.json"));
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, "forbidden");
});

test("frames over 1 MiB are too large in both directions", () => {
  const text = JSON.stringify({ t: "hello", pad: "x".repeat(1 << 20) });
  for (const parse of [parseNodeToCp, parseCpToNode]) {
    const r = parse(text);
    assert.equal(!r.ok && r.code, "too_large");
  }
});

test("id constructors brand valid strings and reject others", () => {
  assert.equal(ids.session("session:01JC2G7Q8M3X9K4T5V6W7Y8Z9A"), "session:01JC2G7Q8M3X9K4T5V6W7Y8Z9A");
  assert.throws(() => ids.session("session:01jc2g7q8m3x9k4t5v6w7y8z9a"), ParseError);
  assert.throws(() => ids.event("node:01JC2G7Q8M3X9K4T5V6W7Y8Z9B/"), ParseError);
  assert.equal(ids.event("cp/01JC2G7Q8M3X9K4T5V6W7Y8Z9A/prompt"), "cp/01JC2G7Q8M3X9K4T5V6W7Y8Z9A/prompt");
});
