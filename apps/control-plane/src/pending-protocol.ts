// The M2 wire shapes (docs/M2-PLAN.md §1.1, §1.4, §1.5) that @alethio/protocol does not carry
// yet. U1 moves them into packages/protocol; then every export here becomes a re-export from
// there, and the raw readers (`effortOf`, `capabilitiesOf`) go, because the protocol parsers
// stop dropping the M2 fields. The PWA imports this file too, so there is one place to swap.
import type { HarnessId, Job, NodeCapabilities as M1Capabilities, NodeSummary, SessionSummary } from "@alethio/protocol";

export type Effort = "low" | "medium" | "high" | "max";
export const EFFORTS: readonly Effort[] = ["low", "medium", "high", "max"];
export type Verdict = "allow" | "deny" | "ask";
export type HarnessState = "ready" | "not_installed" | "broken";
export type ApprovalModel = "per_tool" | "escalation_only" | "none";
export type AuthMode = "gateway_api_key" | "harness_login";
export type RegistryVersion = number;

export interface SkillFile {
  path: string;
  content: string;
}
export interface ToolRule {
  id: string;
  server: string;
  tool: string;
  harnesses: HarnessId[] | null;
  verdict: Verdict;
}
export type RegistryItem =
  | { kind: "skill"; name: string; description: string; body: string; files: SkillFile[] }
  | { kind: "instruction"; name: string; body: string; harnesses: HarnessId[] | null }
  | { kind: "mcp_server"; name: string; command: string; args: string[]; env: [string, string][]; secret_env: string[] }
  | { kind: "tool_policy"; name: "default"; rules: ToolRule[]; default_verdict: "allow" | "deny" };
export type RegistryKind = RegistryItem["kind"];
export const REGISTRY_KINDS: readonly RegistryKind[] = ["skill", "instruction", "mcp_server", "tool_policy"];

export type PendingApiError = { error: "bad_item"; message: string } | { error: "unsupported_verdict" } | { error: "too_large" };

export interface RegistrySnapshot {
  version: RegistryVersion;
  sha256: string;
  items: RegistryItem[];
}

export type SummaryM2 = SessionSummary & { effort: Effort | null; registry_version: RegistryVersion; spend_nanousd: number };

export type StartSessionJob = Extract<Job, { kind: "start_session" }> & { effort: Effort | null; registry: RegistrySnapshot };
export type JobM2 = Exclude<Job, { kind: "start_session" }> | StartSessionJob;

export interface HarnessInfo {
  id: HarnessId;
  version: string;
  adapter_version: string;
  models: string[];
  efforts: Effort[];
  state: HarnessState;
  detail: string | null;
  approval_model: ApprovalModel;
  auth: AuthMode;
}
export interface GatewayModel {
  id: string;
  provider: string;
  available: boolean;
  price: { input_cache_miss_nanousd_per_mtok: number; output_nanousd_per_mtok: number; tiered: boolean } | null;
}
export interface NodeCapabilities {
  os: string;
  harnesses: HarnessInfo[];
  gateway: { models: GatewayModel[] };
}

export type NodeSummaryM2 = Omit<NodeSummary, "capabilities"> & { capabilities: NodeCapabilities };

/** The `model_call` fields the spend fold reads (§1.2). */
export interface ModelCallCost {
  outcome: string;
  partial: boolean;
  tokens: { input_total: number; output: number } | null;
  cost: { nanousd: number } | null;
}

export class ShapeError extends Error {}

type Obj = { [k: string]: unknown };
const fail = (path: string, what: string): never => {
  throw new ShapeError(`${path}: ${what}`);
};
function obj(v: unknown, path: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(path, "expected an object");
  return v as Obj;
}
function str(v: unknown, path: string): string {
  if (typeof v !== "string") fail(path, "expected a string");
  return v as string;
}
function arr<T>(v: unknown, path: string, item: (x: unknown, p: string) => T): T[] {
  if (!Array.isArray(v)) fail(path, "expected an array");
  return (v as unknown[]).map((x, i) => item(x, `${path}[${i}]`));
}
const nullable = <T>(v: unknown, path: string, inner: (x: unknown, p: string) => T): T | null =>
  v === undefined || v === null ? null : inner(v, path);
function oneOf<T extends string>(values: readonly T[]) {
  return (v: unknown, path: string): T => {
    if (typeof v !== "string" || !(values as readonly string[]).includes(v)) fail(path, `expected one of ${values.join(", ")}`);
    return v as T;
  };
}
function matching(name: string, re: RegExp, extra: (s: string) => boolean = () => true) {
  return (v: unknown, path: string): string => {
    const s = str(v, path);
    if (!re.test(s) || !extra(s)) fail(path, `invalid ${name}`);
    return s;
  };
}

const utf8 = (s: string) => new TextEncoder().encode(s).length;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export const skillName = matching("SkillName", /^[a-z0-9][a-z0-9-]{0,63}$/);
export const mcpServerName = matching("McpServerName", /^[a-z][a-z0-9_]{0,15}$/, (s) => !s.includes("__"));
export const envName = matching("EnvName", /^[A-Z][A-Z0-9_]{0,63}$/);
const ruleId = matching("RuleId", /^[a-z0-9][a-z0-9-]{0,31}$/);
const harnessId = matching("HarnessId", /^[a-z][a-z0-9-]{0,63}$/) as (v: unknown, p: string) => HarnessId;
const instructionName = matching("instruction name", /^.{1,64}$/u, (s) => !CONTROL.test(s) && !s.includes("/"));
export const verdict = oneOf<Verdict>(["allow", "deny", "ask"]);
export const effort = oneOf<Effort>(EFFORTS);

export const MAX_SKILL_FILE_BYTES = 64 << 10;

/** §1.9: a relative path inside the skill directory that cannot leave it or collide. */
function skillPath(v: unknown, path: string): string {
  const s = str(v, path);
  if (s.includes("\\") || CONTROL.test(s)) fail(path, "backslash or control character");
  if (s.startsWith("/")) fail(path, "absolute path");
  const parts = s.split("/");
  for (const c of parts) {
    if (c === "" || c === "." || c === "..") fail(path, `bad component ${JSON.stringify(c)}`);
    if (utf8(c) > 255) fail(path, "component over 255 bytes");
  }
  if (parts[0] === ".alethio") fail(path, "under .alethio/");
  return s;
}

const fold = (s: string) => s.normalize("NFC").toUpperCase().toLowerCase();

function skillFiles(v: unknown, path: string): SkillFile[] {
  const files = arr(v, path, (x, p) => {
    const o = obj(x, p);
    const content = str(o.content, `${p}.content`);
    if (utf8(content) > MAX_SKILL_FILE_BYTES) fail(`${p}.content`, "over 64 KiB");
    return { path: skillPath(o.path, `${p}.path`), content };
  });
  const seen = new Set(["skill.md"]);
  files.forEach((f, i) => {
    const key = fold(f.path);
    if (seen.has(key)) fail(`${path}[${i}].path`, "collides with SKILL.md or another path after case folding");
    seen.add(key);
  });
  return files;
}

function absoluteCommand(v: unknown, path: string): string {
  const s = str(v, path);
  if (!s.startsWith("/") || s.includes("\u0000")) fail(path, "expected an absolute path");
  return s;
}

function noDuplicates(names: string[], path: string): void {
  const seen = new Set<string>();
  for (const n of names) {
    if (seen.has(n)) fail(path, `duplicate ${n}`);
    seen.add(n);
  }
}

const ITEMS: { [K in RegistryKind]: (o: Obj) => Extract<RegistryItem, { kind: K }> } = {
  skill: (o) => ({
    kind: "skill",
    name: skillName(o.name, "$.name"),
    description: str(o.description, "$.description"),
    body: str(o.body, "$.body"),
    files: o.files === undefined ? [] : skillFiles(o.files, "$.files"),
  }),
  instruction: (o) => ({
    kind: "instruction",
    name: instructionName(o.name, "$.name"),
    body: str(o.body, "$.body"),
    harnesses: nullable(o.harnesses, "$.harnesses", (x, p) => arr(x, p, harnessId)),
  }),
  mcp_server: (o) => {
    const env = arr(o.env ?? [], "$.env", (x, p): [string, string] => {
      if (!Array.isArray(x) || x.length !== 2) fail(p, "expected [name, value]");
      const pair = x as unknown[];
      return [envName(pair[0], `${p}[0]`), str(pair[1], `${p}[1]`)];
    });
    const secret_env = arr(o.secret_env ?? [], "$.secret_env", envName);
    noDuplicates([...env.map(([n]) => n), ...secret_env], "$.env");
    return {
      kind: "mcp_server",
      name: mcpServerName(o.name, "$.name"),
      command: absoluteCommand(o.command, "$.command"),
      args: arr(o.args ?? [], "$.args", str),
      env,
      secret_env,
    };
  },
  tool_policy: (o) => {
    if (o.name !== "default") fail("$.name", 'expected "default"');
    const rules = arr(o.rules, "$.rules", (x, p): ToolRule => {
      const r = obj(x, p);
      const server = r.server === "*" ? "*" : mcpServerName(r.server, `${p}.server`);
      const tool = str(r.tool, `${p}.tool`);
      if (!tool) fail(`${p}.tool`, "empty");
      return {
        id: ruleId(r.id, `${p}.id`),
        server,
        tool,
        harnesses: nullable(r.harnesses, `${p}.harnesses`, (h, hp) => arr(h, hp, harnessId)),
        verdict: verdict(r.verdict, `${p}.verdict`),
      };
    });
    noDuplicates(rules.map((r) => r.id), "$.rules");
    return { kind: "tool_policy", name: "default", rules, default_verdict: oneOf(["allow", "deny"] as const)(o.default_verdict, "$.default_verdict") };
  },
};

/** Parses one registry item, keeping only its known keys. Throws `ShapeError`. */
export function parseRegistryItem(v: unknown): RegistryItem {
  const o = obj(v, "$");
  return ITEMS[oneOf(REGISTRY_KINDS)(o.kind, "$.kind")](o);
}

/** `effort` from a create body: absent or null is null (an M1 body). Throws `ShapeError`. */
export function effortOf(body: unknown): Effort | null {
  return nullable(obj(body, "$").effort, "$.effort", effort);
}

/** The M2 capability fields a node sends, read from its raw hello. Unknown or bad fields fall back to M1 meaning. */
export function capabilitiesOf(raw: unknown, parsed: M1Capabilities): NodeCapabilities {
  const caps = (typeof raw === "object" && raw !== null ? raw : {}) as Obj;
  const rawHarnesses = Array.isArray(caps.harnesses) ? (caps.harnesses as unknown[]) : [];
  const soft = <T>(f: () => T, fallback: T): T => {
    try {
      return f();
    } catch {
      return fallback;
    }
  };
  const harnesses = parsed.harnesses.map((h, i): HarnessInfo => {
    const x = (rawHarnesses[i] ?? {}) as Obj;
    return {
      ...h,
      efforts: soft(() => arr(x.efforts, "efforts", effort), []),
      state: soft(() => oneOf<HarnessState>(["ready", "not_installed", "broken"])(x.state, "state"), "ready"),
      detail: soft(() => nullable(x.detail, "detail", str), null),
      approval_model: soft(() => oneOf<ApprovalModel>(["per_tool", "escalation_only", "none"])(x.approval_model, "approval_model"), "per_tool"),
      auth: soft(() => oneOf<AuthMode>(["gateway_api_key", "harness_login"])(x.auth, "auth"), "gateway_api_key"),
    };
  });
  const models = soft(
    () =>
      arr(obj(caps.gateway, "gateway").models, "models", (m, p): GatewayModel => {
        const o = obj(m, p);
        const price = nullable(o.price, `${p}.price`, (x, pp) => {
          const q = obj(x, pp);
          const n = (v: unknown, at: string) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fail(at, "expected an integer"));
          return {
            input_cache_miss_nanousd_per_mtok: n(q.input_cache_miss_nanousd_per_mtok, pp),
            output_nanousd_per_mtok: n(q.output_nanousd_per_mtok, pp),
            tiered: q.tiered === true,
          };
        });
        return { id: str(o.id, `${p}.id`), provider: str(o.provider, `${p}.provider`), available: o.available === true, price };
      }),
    [],
  );
  return { os: parsed.os, harnesses, gateway: { models } };
}

/** The M2 summary fields from a raw session list row; an M1 row reads as effort null, registry 0, no spend. */
export function summaryOf(raw: unknown, parsed: SessionSummary): SummaryM2 {
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Obj;
  const int = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);
  return {
    ...parsed,
    effort: typeof o.effort === "string" && (EFFORTS as readonly string[]).includes(o.effort) ? (o.effort as Effort) : null,
    registry_version: int(o.registry_version),
    spend_nanousd: int(o.spend_nanousd),
  };
}
