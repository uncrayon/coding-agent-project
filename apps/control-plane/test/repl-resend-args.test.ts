// A command's arguments can carry numbers JCS refuses (an event's float usage, an unsafe integer):
// they are stored tagged, the entry hashes, and the resend gets the same values back.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ReplClass } from "@alethio/protocol";
import { RESEND, resendArgs } from "../src/repl/classes.ts";
import { resend } from "../src/repl/hooks.ts";
import { jcs } from "../src/repl/jcs.ts";

test("repl-resend-args: floats and unsafe integers in a command round-trip through JCS", () => {
  const events = [{ type: "model_call", payload: { cost: { usd: 0.06584999999999999 }, big: 2 ** 60, n: 3, s: "0.5" } }];
  const cmd = resend("append", { from: "node:01", events }, "k");
  assert.doesNotThrow(() => jcs(cmd));
  assert.deepEqual(resendArgs("SessionDO", "append", (cmd as { args: unknown }).args), ["node:01", events]);
});

const FILES: Record<string, ReplClass> = {
  "board-do.ts": "TaskBoardDO",
  "registry-do.ts": "RegistryDO",
  "repo-do.ts": "RepoDO",
  "session-do.ts": "SessionDO",
  "swarm-do.ts": "SwarmDO",
  "topic-do.ts": "TopicDO",
  "user-do.ts": "UserDO",
};

/** The keys of an object literal's source, `{ a, b: x, c }`, at depth 0. */
function literalKeys(src: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let part = "";
  for (const ch of src.slice(1, -1)) {
    if ("{([".includes(ch)) depth++;
    if ("})]".includes(ch)) depth--;
    if (ch === "," && depth === 0) (keys.push(part), (part = ""));
    else part += ch;
  }
  if (part.trim()) keys.push(part);
  return keys.map((k) => k.split(":")[0]!.trim());
}

test("repl-resend-args: every adapter names the parameters its call site stores, in order", () => {
  const dir = join(import.meta.dirname, "../src");
  const checked: string[] = [];
  for (const [file, cls] of Object.entries(FILES)) {
    const src = readFileSync(join(dir, file), "utf8");
    for (const m of src.matchAll(/resend\("(\w+)", (\{[^}]*\})/g)) {
      const shape = RESEND[cls][m[1]!];
      if (!shape) continue;
      assert.deepEqual(shape, literalKeys(m[2]!), `${cls}.${m[1]} stores ${m[2]}: its adapter must name those keys, not ${JSON.stringify(shape)}`);
      checked.push(`${cls}.${m[1]}`);
    }
  }
  assert.ok(checked.includes("RepoDO.createRepo") && checked.includes("TopicDO.subscribe") && checked.includes("UserDO.removeNode") && checked.includes("SessionDO.nodeRemoved") && checked.includes("SessionDO.endUnstarted"), checked.join(" "));
});

test("repl-resend-args: a re-sent createRepo preserves its write identity", () => {
  const cmd = resend("createRepo", { name: "f-repo", trunk: "main", writeId: "write-1" }, "write-1");
  assert.deepEqual(resendArgs("RepoDO", "createRepo", (cmd as { args: unknown }).args), ["f-repo", "main", "write-1"]);
});
