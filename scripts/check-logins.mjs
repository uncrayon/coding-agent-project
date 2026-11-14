#!/usr/bin/env node
// M5.2 login lint (docs/M5.2-PLAN.md §2, §5 U0-L). Plain `check-logins.mjs` lints the tree,
// `--gates [--final] [--printed-gaps <file>]` checks G1's GATE line and the data keys, and
// `--self-test` runs this script's own negative cases. U5 adds --distribution and --live-proof.
import { readFileSync, readdirSync, existsSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, relative, sep, basename } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");

const DATA_FILES = {
  plan: "apps/node/data/chatgpt-plan.json",
  sandbox: "apps/node/data/sandbox-paths.json",
  credentials: "apps/node/data/credential-paths.json",
  gateway: "apps/node/data/gateway-profile.json",
  policy: "packages/protocol/data/login-policy.json",
};
const P0_DOC = "docs/M5.2-P0.md";

const CREDENTIAL_NAMES = [
  "Claude Code-credentials",
  "Codex Auth",
  "find-generic-password",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "setup-token",
  "apiKeyHelper",
  "--with-access-token",
  "--with-api-key",
  "login --api-key",
  "chatgptAuthTokens",
  "backend-api",
  "app_EMoam",
  "openai-codex",
  "dynamic_agent_client",
];
const LOGIN_STORE_NAMES = ["login.sqlite", "chatgpt_login"];
const LOGIN_STORE_HOME = "apps/node/src/logins/chatgpt.rs";

// The pub items of §1.7's `impl ChatgptBroker` block, the only pub fns U0-S allows.
const BROKER_STUBS = new Set([
  "new", "start", "grant", "on", "login_state", "sign_in", "cancel", "begin_sign_out",
  "finish_sign_out", "changes", "check", "models", "refresh_models", "send",
  "sign_out_offered", "detail",
]);

const SCAN_ROOTS = ["apps", "packages"];
const SKIP_DIRS = new Set(["node_modules", "target", "dist", "build", ".git", ".wrangler", "coverage", "gen", ".next"]);
const TEST_DIRS = new Set(["tests", "test", "__tests__", "fixtures", "e2e"]);
const SOURCE_EXT = /\.(rs|ts|tsx|js|mjs|cjs|html|css|toml|json)$/;
const NAMING_RULE_DIRS = ["apps/web/src/", "apps/desktop/ui/"];
const NAMING_RULE_EXT = /\.(ts|tsx|js|mjs|cjs|html)$/;

const posix = (p) => p.split(sep).join("/");

function isTestPath(path) {
  const parts = path.split("/");
  if (parts.slice(0, -1).some((s) => TEST_DIRS.has(s))) return true;
  return /\.(test|spec)\.[a-z]+$/.test(parts.at(-1)) || /^smoke-[^/]*\.mjs$/.test(parts.at(-1));
}

function isDataFile(path) {
  return /^apps\/node\/data\/[^/]+\.json$/.test(path);
}

function walk(dir, out) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name), out);
    } else if (e.isFile() && SOURCE_EXT.test(e.name)) {
      out.push(posix(relative(ROOT, join(dir, e.name))));
    }
  }
}

function trackedPaths() {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--", ...SCAN_ROOTS], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\0").filter((p) => p && SOURCE_EXT.test(p) && !p.split("/").some((s) => SKIP_DIRS.has(s)) && existsSync(join(ROOT, p)));
  } catch {
    return null;
  }
}

function readTree() {
  let paths = trackedPaths();
  if (!paths) {
    paths = [];
    for (const r of SCAN_ROOTS) if (existsSync(join(ROOT, r))) walk(join(ROOT, r), paths);
  }
  return new Map(paths.sort().map((p) => [p, readFileSync(join(ROOT, p), "utf8")]));
}

// In-module Rust tests follow `#[cfg(test)]`; the lint covers only what ships.
function nonTestText(path, text) {
  if (!path.endsWith(".rs")) return text;
  const at = text.search(/^\s*#\[cfg\(test\)\]/m);
  return at < 0 ? text : text.slice(0, at);
}

function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

// Returns the string literals of JS-like source with their offsets; comments are skipped.
function stringLiterals(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      const start = i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === "\\") i++;
        else if (src[i] === "\n" && c !== "`") break;
        i++;
      }
      out.push({ at: start, text: src.slice(start, i + 1) });
      i++;
    } else {
      i++;
    }
  }
  return out;
}

const blankHtmlComments = (src) => src.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));

export function lintTree(files, credentialPaths) {
  const found = [];
  const credPaths = credentialPaths.map((p) => p.replace(/\*$/, "")).filter((p) => p.length > 3);
  let scanned = 0;
  for (const [path, raw] of files) {
    if (isDataFile(path) || isTestPath(path)) continue;
    scanned++;
    const text = nonTestText(path, raw);
    for (const name of [...CREDENTIAL_NAMES, ...credPaths]) {
      for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) {
        found.push(`${path}:${lineOf(text, at)}: credential name or path "${name}" outside apps/node/data`);
      }
    }
    if (path !== LOGIN_STORE_HOME) {
      for (const name of LOGIN_STORE_NAMES) {
        for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) {
          found.push(`${path}:${lineOf(text, at)}: "${name}" is named only in ${LOGIN_STORE_HOME}`);
        }
      }
    }
    if (NAMING_RULE_DIRS.some((d) => path.startsWith(d)) && NAMING_RULE_EXT.test(path)) {
      const hits = path.endsWith(".html")
        ? [...blankHtmlComments(text).matchAll(/ChatGPT/g)].map((m) => m.index)
        : stringLiterals(text).filter((s) => s.text.includes("ChatGPT")).map((s) => s.at);
      for (const at of hits) found.push(`${path}:${lineOf(text, at)}: a string names ChatGPT outside the policy labels (naming rule, §1.2)`);
    }
    if (path === LOGIN_STORE_HOME) {
      const brokerText = text.replace(/^mod store \{[\s\S]*?^\}/m, (m) => m.replace(/[^\n]/g, " "));
      const re = /^\s*pub(?:\([a-z]+\))?\s+(?:async\s+)?(?:const\s+)?(?:unsafe\s+)?fn\s+([A-Za-z0-9_]+)/gm;
      for (const m of brokerText.matchAll(re)) {
        if (!BROKER_STUBS.has(m[1])) found.push(`${path}:${lineOf(text, m.index)}: pub fn ${m[1]} is not on the U0-S stub list`);
      }
    }
  }
  return { scanned, found };
}

// ---- gates ----

const GAP_NAME = /^[a-z0-9_]+(?::[A-Za-z0-9._-]+)?$/;
const HARNESSES = new Set(["codex", "pi", "dsh"]);

export function parseGateLine(line) {
  const t = line.trim().split(/\s+/);
  const err = (m) => ({ error: m });
  if (t[0] !== "GATE" || !/^G1=(GO|GO_GAP|NO_GO)$/.test(t[1] ?? "")) return err(`GATE line must start "GATE G1=<GO|GO_GAP|NO_GO>": ${line}`);
  const g = { value: t[1].slice(3), provisional: false, gaps: [], pendingGaps: [] };
  let i = 2;
  if (t[i] === "provisional") {
    g.provisional = true;
    i++;
  }
  const date = t[i++] ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return err(`GATE line date must be YYYY-MM-DD, got "${date}"`);
  g.date = date;
  const rev = /^rev=(\d+)$/.exec(t[i++] ?? "");
  if (!rev) return err("GATE line needs rev=<n> after the date");
  g.rev = Number(rev[1]);
  const harn = /^harnesses=(.*)$/.exec(t[i++] ?? "");
  if (!harn) return err("GATE line needs harnesses=<ids>");
  g.harnesses = harn[1] === "" ? [] : harn[1].split(",");
  const gaps = /^gaps=(.*)$/.exec(t[i++] ?? "");
  if (!gaps) return err("GATE line needs gaps=<names>");
  g.gaps = gaps[1] === "" ? [] : gaps[1].split(",");
  if (i < t.length) {
    const p = /^pending_gaps=(.*)$/.exec(t[i++]);
    if (!p) return err(`GATE line has an unexpected token "${t[i - 1]}"`);
    g.pendingGaps = p[1] === "" ? [] : p[1].split(",");
  }
  if (i < t.length) return err(`GATE line has an unexpected token "${t[i]}"`);
  for (const h of g.harnesses) if (!HARNESSES.has(h)) return err(`unknown harness "${h}" in harnesses=`);
  for (const n of [...g.gaps, ...g.pendingGaps]) if (!GAP_NAME.test(n)) return err(`GAP name "${n}" does not match [a-z0-9_]+(:[A-Za-z0-9._-]+)?`);
  return g;
}

// A printed `GAP <name> [<param>]` maps its first space to the colon.
export function gapFromPrinted(printed) {
  const m = /^GAP (\S+)(?: (.+))?$/.exec(printed.trim());
  if (!m) return null;
  return m[2] === undefined ? m[1] : `${m[1]}:${m[2]}`;
}

// GAPs a P0 row recorded: `GAP <name>` result lines at the start of a line, and the names in the
// "### GAP lines" table.
export function recordedGaps(p0Text) {
  const names = new Set();
  for (const l of p0Text.split("\n")) {
    if (/^GAP \S/.test(l)) {
      const n = gapFromPrinted(l);
      if (n) names.add(n);
    }
  }
  const sec = /^### GAP lines\n([\s\S]*?)(?=^#{2,3} )/m.exec(p0Text);
  if (sec) for (const m of sec[1].matchAll(/^\| `([^`|]+)` \|/gm)) names.add(m[1]);
  return names;
}

const isInt = (v, min = 0) => Number.isInteger(v) && v >= min;
const isNameList = (v) => Array.isArray(v) && v.every((s) => typeof s === "string" && s.length > 0);
const isEnum = (...set) => (v) => set.includes(v);
const TOOL_SHAPE_FLAGS = ["supportsAdditionalTools", "supportsMidConvoSystemMessages"];

const KEY_CHECKS = [
  ["plan", "strip", isNameList, "a list of names"],
  ["plan", "drop_tool_types", isNameList, "a list of names"],
  ["plan", "drop_input_items", isNameList, "a list of names"],
  ["plan", "allow", isNameList, "a list of names"],
  ["plan", "request_headers", (v) => isNameList(v) || (v && typeof v === "object" && isNameList(v.pass ?? []) && Object.values(v.set ?? {}).every((s) => typeof s === "string")), "a list of names, or pass and set"],
  ["plan", "tool_shape_flags", (v) => v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((a) => Array.isArray(a) && a.every((f) => TOOL_SHAPE_FLAGS.includes(f))), "slug to Pi's compat flags, or none"],
  ["plan", "unlisted_fields", isEnum("allow", "pass"), "allow or pass"],
  ["plan", "web_search", isEnum("keep", "drop", "unexercised"), "keep, drop or unexercised"],
  ["plan", "tool_shape", isEnum("as_sent", "namespace", "additional_tools"), "as_sent, namespace or additional_tools"],
  ["plan", "dsh_patch_path", (v) => v === "<home>/.dsh/cordis.patch.yml" || v === "$DSH_HOME/profiles/acp/cordis.patch.yml", "path (a) or (b) of row 11"],
  ["plan", "unavailable_fail_after", (v) => isInt(v, 1), "an integer, at least 1"],
  ["plan", "caps.max_calls_per_turn", (v) => isInt(v, 1), "a positive integer"],
  ["plan", "caps.max_inflight_per_session", (v) => isInt(v, 1), "a positive integer"],
  ["plan", "caps.max_calls_per_hour_node", (v) => isInt(v, 1), "a positive integer"],
  ["plan", "helper_models", (v) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0 && Object.entries(v).every(([h, s]) => HARNESSES.has(h) && isNameList(s)), "slug lists per harness"],
  ["plan", "after_turn_grace_s", (v) => typeof v === "number" && v >= 0, "seconds"],
  ["plan", "codex_catalog", (v) => v === "not_needed" || (v && typeof v === "object" && Object.keys(v).length > 0 && Object.values(v).every((x) => x === "not_needed" || x === "needed" || (x && typeof x === "object" && "needed" in x))), "needed with fields or not_needed"],
  ["plan", "refresh_token_storage", isEnum("wrapped", "plain"), "wrapped or plain"],
  ["plan", "first_callback_port", (v) => v === "ephemeral" || v === 1455, "ephemeral or 1455"],
  ["plan", "id_token_alg", (v) => typeof v === "string" && v !== "" && !/^none$/i.test(v) && !/^HS/i.test(v), "one algorithm, not none or HMAC"],
  ["plan", "id_token_azp", (v) => typeof v === "boolean", "true or false"],
  ["plan", "model_defaults", (v) => v && typeof v === "object" && "*" in v && Object.values(v).every((m) => isInt(m?.context_window, 1) && isInt(m?.max_output, 1)), "per slug context_window and max_output, plus a * fallback"],
  ["plan", "body_rule", isEnum("plain", "zstd", "refuse"), "plain, zstd or refuse"],
  ["plan", "encode_over_bytes", (v) => v === null || isInt(v, 1), "bytes or none"],
  ["plan", "body_limit_bytes", (v) => v === null || isInt(v, 1), "bytes or none"],
  ["plan", "store_access_token", (v) => typeof v === "boolean", "true or false"],
  ["plan", "after_second_unknown", isEnum("stop", "retry"), "stop or retry"],
  ["plan", "same_host_reregistration", isEnum("accepted", "refused"), "accepted or refused"],
  ["plan", "account_binding", isEnum("account", "per_client"), "account or per_client"],
  ["sandbox", "mach_allow", isNameList, "a list of names"],
  ["sandbox", "unix_socket_allow", (v) => isNameList(v) && v.every((p) => p.startsWith("/")), "a list of absolute paths"],
  ["sandbox", "cache_vars", isNameList, "a list"],
  ["sandbox", "env_set", (v) => v && typeof v === "object" && !Array.isArray(v) && Object.entries(v).every(([k, s]) => /^[A-Z_][A-Z0-9_]*$/.test(k) && typeof s === "string"), "an object of NAME: value"],
  ["sandbox", "redenied_names", isNameList, "a list"],
  ["sandbox", "locator_vars", isNameList, "a list"],
  // Row 17's {breaks}: the plan's table files it under policy labels, U0-A put it in sandbox-paths.
  [["sandbox", "policy"], "breaks", isNameList, "a list"],
];

function getPath(obj, dotted) {
  return dotted.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);
}

function findKey(data, files, key) {
  for (const f of Array.isArray(files) ? files : [files]) {
    const v = getPath(data[f], key);
    if (v !== undefined) return { v, file: f };
    if (f === "policy" && data.policy) {
      for (const h of Object.values(data.policy.labels ?? {})) {
        const lv = getPath(h, key);
        if (lv !== undefined) return { v: lv, file: "policy" };
      }
      for (const h of Object.values(data.policy.providers ?? {})) {
        const lv = getPath(h, key);
        if (lv !== undefined) return { v: lv, file: "policy" };
      }
    }
  }
  return null;
}

export function checkDataKeys(data) {
  const problems = [];
  const where = {};
  for (const [files, key, ok, want] of KEY_CHECKS) {
    const hit = findKey(data, files, key);
    if (!hit) problems.push(`data key ${key} is missing from ${Array.isArray(files) ? files.join(" or ") : files}`);
    else {
      where[key] = hit.file;
      if (!ok(hit.v)) problems.push(`data key ${key} in ${hit.file} is not ${want}: ${JSON.stringify(hit.v).slice(0, 80)}`);
    }
  }
  return { problems, where };
}

function provisionalKeyCount(data) {
  let n = 0;
  for (const d of Object.values(data)) if (Array.isArray(d?.provisional_keys)) n += d.provisional_keys.length;
  return n;
}

export function checkGates({ p0Text, data, printedGaps = [], final = false }) {
  const problems = [];
  const lines = p0Text.split("\n").filter((l) => l.startsWith("GATE G1="));
  if (lines.length !== 1) return { problems: [`${P0_DOC} needs exactly one line starting "GATE G1=", found ${lines.length}`] };
  const g = parseGateLine(lines[0]);
  if (g.error) return { problems: [g.error] };
  if (g.value === "NO_GO") problems.push("G1 reads NO_GO");
  if (g.value === "GO_GAP" && g.gaps.length === 0) problems.push("G1=GO_GAP lists no GAP");
  if (g.value !== "NO_GO" && g.harnesses.length === 0) problems.push("G1 keeps no harness");
  const listed = new Set([...g.gaps, ...g.pendingGaps]);
  for (const name of recordedGaps(p0Text)) if (!listed.has(name)) problems.push(`GAP ${name} is recorded in ${P0_DOC} but not on the GATE line`);
  for (const p of printedGaps) {
    const name = gapFromPrinted(p);
    if (!name || !GAP_NAME.test(name)) problems.push(`printed GAP line is malformed: ${p}`);
    else if (!listed.has(name)) problems.push(`printed GAP ${name} is not on the GATE line`);
  }
  const openai = data.policy?.providers?.openai;
  if (openai && g.value !== "NO_GO") {
    const a = [...(openai.harnesses ?? [])].sort().join(",");
    const b = [...g.harnesses].sort().join(",");
    if (a !== b) problems.push(`login-policy.json openai harnesses (${a}) differ from the GATE line's harnesses= (${b})`);
  }
  problems.push(...checkDataKeys(data).problems);
  const keys = provisionalKeyCount(data);
  if (final) {
    if (g.provisional) problems.push("GATE line is provisional");
    if (g.pendingGaps.length) problems.push(`pending_gaps is not empty: ${g.pendingGaps.join(",")}`);
    if (keys) problems.push(`${keys} provisional_keys remain in the data files`);
  }
  return { problems, provisional: g.provisional, pending: g.pendingGaps.length, keys };
}

function loadData() {
  const data = {};
  for (const [k, p] of Object.entries(DATA_FILES)) {
    try {
      data[k] = JSON.parse(readFileSync(join(ROOT, p), "utf8"));
    } catch (e) {
      data[k] = undefined;
      data[`${k}__error`] = `${p}: ${e.message}`;
    }
  }
  return data;
}

// ---- self-test ----

const GOOD_LINE = "GATE G1=GO_GAP provisional 2026-11-11 rev=11 harnesses=codex,pi,dsh gaps=a_b,sandbox_ipc_reach:com.apple.logd pending_gaps=";
const GOOD_DATA = () => ({
  plan: {
    strip: ["x"], drop_tool_types: ["t"], drop_input_items: ["i"], allow: ["model"],
    request_headers: { pass: ["accept"], set: { "user-agent": "A/{version}" } },
    tool_shape_flags: { "gpt-5.5": ["supportsMidConvoSystemMessages"], other: [] },
    unlisted_fields: "allow", web_search: "keep", tool_shape: "as_sent",
    dsh_patch_path: "<home>/.dsh/cordis.patch.yml", unavailable_fail_after: 4,
    caps: { max_calls_per_turn: 100, max_inflight_per_session: 2, max_calls_per_hour_node: 300 },
    helper_models: { codex: ["s"], pi: [], dsh: [] }, after_turn_grace_s: 2,
    codex_catalog: { bundled: "not_needed", unbundled: "needed" },
    refresh_token_storage: "plain", first_callback_port: "ephemeral", id_token_alg: "RS256", id_token_azp: false,
    model_defaults: { "gpt-5.5": { context_window: 1, max_output: 1 }, "*": { context_window: 1, max_output: 1 } },
    body_rule: "plain", encode_over_bytes: null, body_limit_bytes: null,
    store_access_token: false, after_second_unknown: "stop",
    same_host_reregistration: "accepted", account_binding: "account",
    provisional_keys: ["allow"],
  },
  sandbox: {
    mach_allow: ["com.apple.logd"], unix_socket_allow: ["/private/var/run/syslog"], cache_vars: [], env_set: { PIP_USE_DEPRECATED: "legacy-certs" },
    redenied_names: [".npmrc"], locator_vars: ["PYENV_ROOT"], breaks: ["pip_download"], provisional_keys: [],
  },
  policy: { providers: { openai: { harnesses: ["codex", "pi", "dsh"] } }, labels: {} },
});
const GOOD_P0 = (line = GOOD_LINE, extra = "") => `# t\n\n${line}\n\n### GAP lines\n\n| GAP | Row |\n|---|---|\n| \`a_b\` | standing |\n\n## next\n${extra}`;

function selfTest() {
  const results = [];
  const check = (name, cond) => results.push([name, Boolean(cond)]);
  const gates = (o = {}) => checkGates({ p0Text: GOOD_P0(), data: GOOD_DATA(), ...o });
  const ok = (r) => r.problems.length === 0;
  const flagged = (r, re) => r.problems.some((p) => re.test(p));

  const lintOf = (files, cred = ["~/.ssh"]) => lintTree(new Map(Object.entries(files)), cred).found;
  for (const name of CREDENTIAL_NAMES) {
    check(`lint flags ${name}`, lintOf({ "apps/node/src/x.rs": `let s = "${name}";` }).length === 1);
  }
  check("lint flags a credential path from credential-paths.json", lintOf({ "apps/node/src/x.rs": `"~/.ssh/id"` }).length === 1);
  check("lint allows credential names in apps/node/data/*.json", lintOf({ "apps/node/data/chatgpt-plan.json": `"dynamic_agent_client"` }).length === 0);
  check("lint flags a credential name in packages data", lintOf({ "packages/protocol/data/x.json": `"app_EMoam"` }).length === 1);
  check("lint skips test files and in-module tests", lintOf({
    "apps/node/tests/a.rs": "backend-api",
    "apps/web/src/a.test.ts": "backend-api",
    "apps/node/src/y.rs": "fn a() {}\n#[cfg(test)]\nmod t { const S: &str = \"backend-api\"; }",
  }).length === 0);
  check("lint reports file and line", lintOf({ "apps/node/src/x.rs": "a\nb\nsetup-token" })[0]?.startsWith("apps/node/src/x.rs:3:"));
  check("naming rule flags ChatGPT in a ts string", lintOf({ "apps/web/src/a.ts": `const t = 'Sign in with ChatGPT';` }).length === 1);
  check("naming rule flags ChatGPT in a template literal", lintOf({ "apps/desktop/ui/a.js": "const t = `Hi ${x} ChatGPT`;" }).length === 1);
  check("naming rule flags ChatGPT in html", lintOf({ "apps/desktop/ui/index.html": "<p>ChatGPT</p>" }).length === 1);
  check("naming rule ignores comments and identifiers", lintOf({ "apps/web/src/a.ts": `// ChatGPT\n/* ChatGPT */\nconst chatgpt_sign_in = "chatgpt_sign_in";` }).length === 0);
  check("naming rule is scoped to web and the setup ui", lintOf({ "apps/node/src/a.ts": `"ChatGPT"` }).length === 0);
  check("naming rule leaves policy labels alone", lintOf({ "packages/protocol/data/login-policy.json": `"Sign in with ChatGPT"` }).length === 0);
  check("login store names only in logins/chatgpt.rs", lintOf({ "apps/node/src/outbox.rs": `"chatgpt_login"`, [LOGIN_STORE_HOME]: `"login.sqlite"` }).length === 1);
  check("pub fn off the stub list is flagged", lintOf({ [LOGIN_STORE_HOME]: "impl B {\n    pub fn token(&self) {}\n    pub(crate) async fn send(&self) {}\n}" }).length === 1);
  check("pub fns inside mod store are not the broker's", lintOf({ [LOGIN_STORE_HOME]: "impl B {\n    pub fn send(&self) {}\n}\nmod store {\n    pub fn open() {}\n}\nimpl C {\n    pub fn raw() {}\n}" }).length === 1);
  check("a smoke script is a test path", lintOf({ "apps/desktop/smoke-app.mjs": "find-generic-password" }).length === 0);
  check("pub(crate) fn off the stub list is flagged", lintOf({ [LOGIN_STORE_HOME]: "    pub(crate) fn raw() {}" }).length === 1);

  check("a good provisional line passes", ok(gates()));
  check("--gates reports provisional, pending and keys", (() => { const r = gates(); return r.provisional === true && r.pending === 0 && r.keys === 1; })());
  check("NO_GO fails", flagged(gates({ p0Text: GOOD_P0("GATE G1=NO_GO 2026-11-11 rev=11 harnesses= gaps=") }), /NO_GO/));
  check("GO with an empty gaps list passes", ok(gates({ p0Text: "GATE G1=GO 2026-11-11 rev=11 harnesses=codex,pi,dsh gaps=\n" })));
  check("GO_GAP with no GAP fails", flagged(gates({ p0Text: GOOD_P0("GATE G1=GO_GAP 2026-11-11 rev=11 harnesses=codex,pi,dsh gaps=") }), /lists no GAP/));
  check("a missing GATE line fails", flagged(gates({ p0Text: "# no gate\n" }), /exactly one/));
  check("a bad value fails", flagged(gates({ p0Text: GOOD_P0("GATE G1=GOGAP 2026-11-11 rev=11 harnesses=codex gaps=a") }), /GATE G1=/));
  check("a bad date fails", flagged(gates({ p0Text: GOOD_P0("GATE G1=GO 2026-13-45 rev=11 harnesses=codex gaps=") }), /date/));
  check("an unknown harness fails", flagged(gates({ p0Text: GOOD_P0("GATE G1=GO 2026-11-11 rev=11 harnesses=codex,x gaps=") }), /unknown harness/));
  check("harnesses must match login-policy.json", flagged(gates({ p0Text: GOOD_P0("GATE G1=GO 2026-11-11 rev=11 harnesses=codex gaps=") }), /differ/));
  check("a parameterised name passes", ok(gates()) && GAP_NAME.test("sandbox_ipc_reach:com.apple.trustd.agent"));
  check("a param with a space fails", !GAP_NAME.test("sandbox_ipc_reach:a b") && flagged(gates({ p0Text: GOOD_P0("GATE G1=GO_GAP 2026-11-11 rev=11 harnesses=codex,pi,dsh gaps=a_b,x:a b") }), /unexpected token/));
  check("a param with a comma fails", !GAP_NAME.test("x:a,b") && flagged(gates({ printedGaps: ["GAP x a,b"] }), /malformed/));
  check("a printed GAP maps its first space to the colon", gapFromPrinted("GAP sandbox_ipc_reach com.apple.logd") === "sandbox_ipc_reach:com.apple.logd");
  check("a printed GAP on the line passes", ok(gates({ printedGaps: ["GAP sandbox_ipc_reach com.apple.logd", "GAP a_b"] })));
  check("a printed parameterised GAP not on the line fails", flagged(gates({ printedGaps: ["GAP sandbox_ipc_reach com.apple.diagnosticd"] }), /not on the GATE line/));
  check("a printed GAP listed only as pending passes", ok(gates({ p0Text: GOOD_P0(GOOD_LINE + "z_y"), printedGaps: ["GAP z_y"] })));
  check("a recorded GAP missing from the line fails", flagged(gates({ p0Text: GOOD_P0(GOOD_LINE, "\nGAP codex_network_under_profile\n") }), /codex_network_under_profile/));
  check("a recorded GAP in the GAP table missing from the line fails", flagged(gates({ p0Text: GOOD_P0().replace("| `a_b` | standing |", "| `a_b` | standing |\n| `q_r` | standing |") }), /q_r/));
  check("--final fails on provisional", flagged(gates({ final: true }), /provisional/));
  const finalLine = "GATE G1=GO_GAP 2026-11-12 rev=11 harnesses=codex,pi,dsh gaps=a_b";
  const cleanData = () => { const d = GOOD_DATA(); d.plan.provisional_keys = []; return d; };
  check("--final passes on a final line and clean data", ok(checkGates({ p0Text: GOOD_P0(finalLine), data: cleanData(), final: true })));
  check("--final fails on a pending GAP", flagged(checkGates({ p0Text: GOOD_P0(finalLine + " pending_gaps=sandbox_ipc_reach:com.apple.logd"), data: cleanData(), final: true }), /pending_gaps/));
  check("--final fails on a provisional key", flagged(checkGates({ p0Text: GOOD_P0(finalLine), data: GOOD_DATA(), final: true }), /provisional_keys/));
  check("--gates without --final passes with a pending GAP", ok(checkGates({ p0Text: GOOD_P0(GOOD_LINE + "z_y"), data: GOOD_DATA() })));
  const without = (key) => { const d = GOOD_DATA(); delete d.plan[key]; return flagged(gates({ data: d }), new RegExp(`${key} is missing`)); };
  check("a missing data key fails", ["strip", "web_search", "refresh_token_storage", "model_defaults", "body_limit_bytes"].every(without)
    && (() => { const d = GOOD_DATA(); delete d.plan.caps; return flagged(gates({ data: d }), /caps.max_calls_per_turn is missing/); })());
  const bad = (file, key, value, re) => { const d = GOOD_DATA(); d[file][key] = value; return flagged(gates({ data: d }), re); };
  check("a value outside its set fails", [
    ["plan", "tool_shape", "wrapped"], ["plan", "web_search", "maybe"], ["plan", "unlisted_fields", "deny"],
    ["plan", "refresh_token_storage", "keychain"], ["plan", "first_callback_port", 1456], ["plan", "id_token_alg", "none"],
    ["plan", "id_token_alg", "HS256"], ["plan", "id_token_azp", "false"], ["plan", "body_rule", "gzip"],
    ["plan", "after_second_unknown", "ignore"], ["plan", "same_host_reregistration", "maybe"], ["plan", "account_binding", "both"],
    ["plan", "unavailable_fail_after", 0], ["plan", "strip", "client_metadata"], ["plan", "dsh_patch_path", "/tmp/x"],
    ["plan", "tool_shape_flags", { s: ["bogus"] }], ["plan", "helper_models", { gemini: [] }],
    ["plan", "model_defaults", { "gpt-5.5": { context_window: 1, max_output: 1 } }], ["plan", "encode_over_bytes", 0],
    ["sandbox", "unix_socket_allow", ["relative"]], ["sandbox", "mach_allow", "all"], ["sandbox", "env_set", ["PIP_USE_DEPRECATED"]], ["sandbox", "env_set", { pip: "x" }],
  ].every(([f, k, v]) => bad(f, k, v, new RegExp(`data key ${k} .* is not`))));
  check("a bad cap fails", (() => { const d = GOOD_DATA(); d.plan.caps.max_calls_per_turn = 0; return flagged(gates({ data: d }), /max_calls_per_turn/); })());
  check("breaks is found in sandbox-paths or in the policy", (() => {
    const d = GOOD_DATA();
    delete d.sandbox.breaks;
    const missing = flagged(gates({ data: d }), /breaks is missing/);
    d.policy.labels = { openai: { breaks: ["pip_download"] } };
    return missing && !flagged(gates({ data: d }), /breaks/);
  })());

  const failed = results.filter(([, p]) => !p);
  for (const [n] of failed) console.log(`FAIL self-test case: ${n}`);
  if (failed.length) return false;
  console.log("OK check-logins self-test");
  return true;
}

// ---- main ----

function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  if (flags.has("--self-test")) return selfTest() ? 0 : 1;
  if (flags.has("--gates")) {
    const data = loadData();
    const dataErrors = Object.entries(data).filter(([k]) => k.endsWith("__error")).map(([, v]) => v);
    let printed = [];
    const at = argv.indexOf("--printed-gaps");
    if (at >= 0) {
      const f = argv[at + 1];
      if (!f) {
        console.log("FAIL gates: --printed-gaps needs a file");
        return 1;
      }
      printed = readFileSync(f, "utf8").split("\n").filter((l) => /^GAP \S/.test(l));
    }
    const p0Path = join(ROOT, P0_DOC);
    if (!existsSync(p0Path)) {
      console.log(`FAIL gates: ${P0_DOC} is missing`);
      return 1;
    }
    const r = checkGates({ p0Text: readFileSync(p0Path, "utf8"), data, printedGaps: printed, final: flags.has("--final") });
    const problems = [...dataErrors, ...r.problems];
    if (problems.length) {
      for (const p of problems) console.log(`FAIL gates: ${p}`);
      return 1;
    }
    console.log(`OK gates: G1 data keys present and in their sets, recorded GAPs listed provisional=${r.provisional ? "yes" : "no"} pending_gaps=${r.pending} provisional_keys=${r.keys}`);
    return 0;
  }
  const unknown = argv.filter((a) => a.startsWith("--"));
  if (unknown.length) {
    console.error(`usage: ${basename(process.argv[1])} [--self-test | --gates [--final] [--printed-gaps <file>]]`);
    return 2;
  }
  let credPaths;
  try {
    credPaths = JSON.parse(readFileSync(join(ROOT, DATA_FILES.credentials), "utf8")).paths;
  } catch (e) {
    console.log(`FAIL logins: ${DATA_FILES.credentials}: ${e.message}`);
    return 1;
  }
  const { scanned, found } = lintTree(readTree(), credPaths);
  if (found.length) {
    for (const f of found) console.log(`FAIL logins: ${f}`);
    return 1;
  }
  console.log(`OK logins: ${scanned} files, credential names only in apps/node/data/*.json`);
  return 0;
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(main(process.argv.slice(2)));
