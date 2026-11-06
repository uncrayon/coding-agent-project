import type { HarnessId, HarnessInfo } from "@alethio/protocol";
import assert from "node:assert/strict";
import { test } from "node:test";
import { harnessView, type Harness } from "../src/scope.ts";

const base: HarnessInfo = { id: "codex" as HarnessId, version: "0.165.0", adapter_version: "2.5.0", models: [], efforts: [], state: "broken", detail: "timed out", approval_model: "escalation_only", auth: "gateway_api_key" };
const h = (o: Partial<Harness>): Harness => ({ ...base, ...o });

test("harness view: starting, retrying, broken, ready and not installed", () => {
  assert.equal(harnessView(h({ probe: { attempt: 0, next_at: null, last_error: null } })), "starting");
  assert.equal(harnessView(h({ probe: { attempt: 2, next_at: "2026-11-06T12:00:00.000Z", last_error: "exited: 1" } })), "retrying");
  assert.equal(harnessView(h({ probe: { attempt: 8, next_at: null, last_error: "gave up" } })), "broken");
  assert.equal(harnessView(h({})), "broken", "an M4 node's broken harness has no probe");
  assert.equal(harnessView(h({ state: "ready", probe: { attempt: 1, next_at: null, last_error: null } })), "ready");
  assert.equal(harnessView(h({ state: "not_installed" })), "not_installed");
});
