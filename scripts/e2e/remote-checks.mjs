// The judgements of remote.mjs that can be tried without two machines (remote-checks.test.mjs).

export const ROWS = { scripted: ["a", "b", "c", "d", "e", "f", "g"], live: ["l", "f"] };

export const unknownRows = (asked, rows) => asked.filter((r) => !rows.includes(r));

/** Row d's line must give the test's own refusal of git as the reason, not any reason at all. */
export const namesBlockedGit = (line) => /^work not returned: .*(git is blocked by the test|error: 503)/s.test(line);

/** A test runner's summary with a test counted (node's TAP and spec reporters). */
const TEST_SUMMARY = /(?:#|ℹ) (?:tests|pass) [1-9]/;

/**
 * Whether a shell call of the session printed that tests ran; a command that only names them says
 * nothing. The seed repo has no test, so a count means the helper's tests had arrived.
 */
export function ranTests(events) {
  const calls = new Map(events.filter((e) => e.type === "tool_call" && (e.payload.kind === "execute" || e.payload.raw_input?.command)).map((e) => [e.payload.tool_call_id, ""]));
  for (const { type, payload: p } of events) {
    if (!calls.has(p?.tool_call_id)) continue;
    // Pi and Codex stream a terminal's output; OpenCode and dsh put it in the result.
    const meta = p.raw?._meta;
    const out = meta?.terminal_output?.data ?? meta?.terminal_output_delta?.data ?? (type === "tool_result" ? p.content?.map((c) => c.content?.text ?? "").join("") : "");
    calls.set(p.tool_call_id, calls.get(p.tool_call_id) + (out ?? ""));
  }
  return [...calls.values()].some((out) => TEST_SUMMARY.test(out));
}

/** Run in the server over "$@" with the key on stdin, never in an argument list; prints the files holding it. */
export const KEY_SCAN = `grep -rlaF --exclude='node.sqlite*' -f - "$@" 2>/dev/null; true`;
