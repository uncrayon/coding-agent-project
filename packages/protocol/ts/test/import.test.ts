import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEvent, VARIANTS } from "@alethio/protocol";

test("package imports by name and parses", () => {
  assert.ok(VARIANTS.includes("event.prompt"));
  assert.equal(parseEvent("{}").ok, false);
});
