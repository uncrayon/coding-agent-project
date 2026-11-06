// A command's arguments can carry numbers JCS refuses (an event's float usage, an unsafe integer):
// they are stored tagged, the entry hashes, and the resend gets the same values back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { resendArgs } from "../src/repl/classes.ts";
import { resend } from "../src/repl/hooks.ts";
import { jcs } from "../src/repl/jcs.ts";

test("repl-resend-args: floats and unsafe integers in a command round-trip through JCS", () => {
  const events = [{ type: "model_call", payload: { cost: { usd: 0.06584999999999999 }, big: 2 ** 60, n: 3, s: "0.5" } }];
  const cmd = resend("append", { from: "node:01", events }, "k");
  assert.doesNotThrow(() => jcs(cmd));
  assert.deepEqual(resendArgs("SessionDO", "append", (cmd as { args: unknown }).args), ["node:01", events]);
});
