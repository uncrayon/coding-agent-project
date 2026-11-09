// Two checks on the PWA's source (docs/M5.1-PLAN.md §1.6, §1.7):
//   html     no raw HTML sink under apps/web/src: agent text renders as text only.
//   testids  every button and link with a data-testid in apps/web/src/views is an action in
//            SCREENS or named in IGNORED_TESTIDS, and every listed testid is still in views/.
// Prints OK or FAIL lines; exits non-zero on any FAIL.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { IGNORED_TESTIDS, SCREENS } from "../apps/web/src/screens.ts";

const repo = join(import.meta.dirname, "..");
const src = join(repo, "apps/web/src");
const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
const files = walk(src).filter((f) => /\.(tsx?|m?js)$/.test(f));
let failed = false;
const fail = (line) => {
  failed = true;
  console.log(`FAIL ${line}`);
};

const SINKS = /dangerouslySetInnerHTML|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write(?:ln)?\b/g;
const sinks = files.flatMap((f) =>
  readFileSync(f, "utf8")
    .split("\n")
    .flatMap((line, i) => [...line.matchAll(SINKS)].map((m) => `${relative(repo, f)}:${i + 1} ${m[0]}`)),
);
if (sinks.length) for (const s of sinks) fail(`html: raw HTML sink ${s}`);
else console.log("OK html: no raw HTML sinks in apps/web/src");

/** The opening tag starting at `at`, up to its closing `>` outside braces and strings. */
function openingTag(text, at) {
  let depth = 0;
  let quote = null;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) return text.slice(at, i + 1);
  }
  return text.slice(at);
}

/** The `{…}` starting at `at`, braces balanced. */
function braced(text, at) {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(at, i + 1);
  }
  return text.slice(at);
}

/** The testids an attribute can take: a literal, or each string and template in its expression (`${…}` as `*`). */
function testidsOf(tag) {
  const literal = tag.match(/data-testid="([^"]+)"/);
  if (literal) return [literal[1]];
  const at = tag.indexOf("data-testid={");
  if (at < 0) return [];
  const expr = braced(tag, at + "data-testid=".length);
  const ids = [...expr.matchAll(/"([^"]+)"|`([^`]+)`/g)].map((m) => m[1] ?? m[2].replace(/\$\{[^}]*\}/g, "*"));
  return ids.length ? ids : ["<expression>"];
}

const views = files.filter((f) => f.includes(`${join("src", "views")}`));
const found = new Map();
for (const f of views) {
  const text = readFileSync(f, "utf8");
  for (const m of text.matchAll(/<(button|a)[\s>]/g)) {
    const tag = openingTag(text, m.index);
    for (const id of testidsOf(tag)) found.set(id, `${relative(repo, f)}:${text.slice(0, m.index).split("\n").length}`);
  }
}
const listed = new Set(SCREENS.flatMap((s) => s.actions.map((a) => a.testid)));
const ignored = new Set(Object.keys(IGNORED_TESTIDS));
const unlisted = [...found].filter(([id]) => !listed.has(id) && !ignored.has(id));
for (const [id, where] of unlisted) fail(`testids: ${id} at ${where} is in neither SCREENS nor IGNORED_TESTIDS`);
const viewText = views.map((f) => readFileSync(f, "utf8")).join("\n");
const stale = [...listed, ...ignored].filter((id) => !found.has(id) && !viewText.includes(`"${id}"`));
for (const id of stale) fail(`testids: ${id} is listed but no view has it`);
if (!unlisted.length && !stale.length) console.log("OK testids: every action in views/ is in SCREENS or IGNORED_TESTIDS");
process.exit(failed ? 1 : 0);
