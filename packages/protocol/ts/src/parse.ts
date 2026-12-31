// Parsers for untrusted text. The Rust crate (`packages/protocol/rust/src/parse.rs`) is the
// oracle: `scripts/protocol-check.sh` runs both over the fixture corpus and requires the same
// verdict, error code and value. Shared rules:
// - A JSON number is an integer only when it is a safe integer, as `JSON.parse` sees it.
// - Unknown keys are dropped. A missing nullable or JSON-typed field reads as null.
// - Node link frames over 1 MiB are `too_large`. In a node `events` frame, more than 256
//   events, or one event over 256 KiB of compact JSON, is `too_large`, checked before shape.
// - A node event outside the node allow-list is `forbidden`.

import type * as P from "./generated/index.ts";
import { LOGIN_PROVIDERS, loginPairAllowed } from "./login-policy.ts";

export type ParseErrorCode = "malformed" | "too_large" | "forbidden";
export type Parsed<T> = { ok: true; value: T } | { ok: false; code: ParseErrorCode; message: string };

export class ParseError extends Error {
  code: ParseErrorCode;
  constructor(code: ParseErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export const PROTOCOL_VERSION = 1;
export const ENVELOPE_VERSION = 1;
export const MAX_FRAME_BYTES = 1 << 20;
export const MAX_EVENT_BYTES = 256 << 10;
export const MAX_BATCH_EVENTS = 256;

type Json = P.JsonValue;
type Obj = { [k: string]: unknown };

function fail(path: string, what: string): never {
  throw new ParseError("malformed", `${path}: ${what}`);
}

function obj(v: unknown, path: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(path, "expected an object");
  return v as Obj;
}

function str(v: unknown, path: string): string {
  if (typeof v !== "string") fail(path, "expected a string");
  return v;
}

function bool(v: unknown, path: string): boolean {
  if (typeof v !== "boolean") fail(path, "expected a boolean");
  return v;
}

function uint(v: unknown, path: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) fail(path, "expected a non-negative integer");
  return v;
}

function f64(v: unknown, path: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) fail(path, "expected a number");
  return v;
}

function json(v: unknown): Json {
  return v === undefined ? null : (v as Json);
}

/** A required JSON-typed field: null is a value, absence is an error. */
function present(v: unknown, path: string): Json {
  if (v === undefined) fail(path, "missing field");
  return v as Json;
}

function arr<T>(v: unknown, path: string, item: (x: unknown, p: string) => T): T[] {
  if (!Array.isArray(v)) fail(path, "expected an array");
  return v.map((x, i) => item(x, `${path}[${i}]`));
}

function nullable<T>(v: unknown, path: string, inner: (x: unknown, p: string) => T): T | null {
  return v === undefined || v === null ? null : inner(v, path);
}

function oneOf<T extends string>(values: readonly T[]) {
  return (v: unknown, path: string): T => {
    if (typeof v !== "string" || !(values as readonly string[]).includes(v)) fail(path, `expected one of ${values.join(", ")}`);
    return v as T;
  };
}

/** Builds an object, leaving out optional keys whose value is absent or null. */
function pick<T>(entries: Record<string, unknown>, optional: readonly string[] = []): T {
  const out: Obj = {};
  for (const [k, v] of Object.entries(entries)) {
    if (optional.includes(k) && (v === undefined || v === null)) continue;
    out[k] = v;
  }
  return out as T;
}

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const GIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const HARNESS = /^[a-z][a-z0-9-]{0,63}$/;

const prefixedUlid = (prefix: string) => (s: string) => s.startsWith(prefix) && ULID.test(s.slice(prefix.length));
const isNodeId = prefixedUlid("node:");

function isEventId(s: string): boolean {
  const i = s.indexOf("/");
  if (i < 0 || i === s.length - 1) return false;
  const origin = s.slice(0, i);
  return origin === "cp" || isNodeId(origin);
}

function branded<T>(name: string, valid: (s: string) => boolean) {
  return (v: unknown, path: string): T => {
    const s = str(v, path);
    if (!valid(s)) fail(path, `invalid ${name}`);
    return s as T;
  };
}

const sessionId = branded<P.SessionId>("SessionId", prefixedUlid("session:"));
const nodeId = branded<P.NodeId>("NodeId", isNodeId);
const deviceId = branded<P.DeviceId>("DeviceId", prefixedUlid("device:"));
const eventId = branded<P.EventId>("EventId", isEventId);
const toolCallId = branded<P.ToolCallId>("ToolCallId", (s) => s.length > 0);
const requestId = branded<P.RequestId>("RequestId", prefixedUlid("apr_"));
const harnessId = branded<P.HarnessId>("HarnessId", (s) => HARNESS.test(s));
const seq = (v: unknown, p: string) => uint(v, p) as P.Seq;
const epoch = (v: unknown, p: string) => uint(v, p) as P.Epoch;
const nodeSeq = (v: unknown, p: string) => uint(v, p) as P.NodeSeq;
const timestamp = branded<string>("timestamp", (s) => RFC3339.test(s));
const ascii = (re: RegExp) => (s: string) => re.test(s);
const providerId = branded<P.ProviderId>("ProviderId", ascii(/^[a-z][a-z0-9-]{0,31}$/));
const skillName = branded<P.SkillName>("SkillName", ascii(/^[a-z0-9][a-z0-9-]{0,63}$/));
const mcpServerName = branded<P.McpServerName>("McpServerName", (s) => /^[a-z][a-z0-9_]{0,15}$/.test(s) && !s.includes("__"));
const envName = branded<P.EnvName>("EnvName", ascii(/^[A-Z][A-Z0-9_]{0,63}$/));
const ruleId = branded<P.RuleId>("RuleId", ascii(/^[a-z0-9][a-z0-9-]{0,31}$/));
const modelCallId = branded<P.ModelCallId>("ModelCallId", prefixedUlid("mc_"));
const hubCallId = branded<P.HubCallId>("HubCallId", prefixedUlid("hc_"));
const registryVersion = (v: unknown, p: string) => uint(v, p) as P.RegistryVersion;
const agentName = branded<P.AgentName>("AgentName", ascii(/^[a-z][a-z0-9-]{0,23}$/));
const profileName = branded<P.ProfileName>("ProfileName", ascii(/^[a-z][a-z0-9-]{0,31}$/));
const a2aName = branded<P.A2aName>("A2aName", ascii(/^[a-z][a-z0-9-]{0,31}$/));
const gitSha = branded<string>("git sha", (s) => GIT_SHA.test(s));
const cpId = branded<P.CpId>("CpId", ascii(/^[a-z][a-z0-9-]{0,15}$/));
const repoName = branded<P.RepoName>("RepoName", ascii(/^[a-z][a-z0-9-]{0,31}$/));
const sourceName = branded<P.SourceName>("SourceName", ascii(/^[a-z][a-z0-9-]{0,31}$/));
const sha1 = branded<P.Sha1>("Sha1", ascii(/^[0-9a-f]{40}$/));
const doltDb = branded<P.DoltDb>("DoltDb", ascii(/^[a-z][a-z0-9_]{0,31}$/));
const doltHash = branded<P.DoltHash>("DoltHash", ascii(/^[0-9a-v]{32}$/));
const workItemId = branded<P.WorkItemId>("WorkItemId", prefixedUlid("wi_"));
const setId = branded<P.SetId>("SetId", prefixedUlid("set_"));
const hex64 = branded<string>("sha256", ascii(/^[0-9a-f]{64}$/));
const OBJECT_KINDS = ["user", "registry", "session", "swarm", "board", "topic", "repo"];
const objectName = branded<P.ObjectName>("ObjectName", (s) => {
  const i = s.indexOf(":");
  return s.length <= 160 && /^[\x21-\x7e]+$/.test(s) && i > 0 && i < s.length - 1 && OBJECT_KINDS.includes(s.slice(0, i));
});

/** `git check-ref-format --branch` for the part after `refs/heads/`; mirrors `is_branch_ref`. */
export function isBranchRef(s: string): boolean {
  if (!s.startsWith("refs/heads/")) return false;
  const name = s.slice("refs/heads/".length);
  if (new TextEncoder().encode(s).length > 200 || name === "" || name === "@" || name.endsWith("/") || name.endsWith(".")) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if ([...name].some((c) => c.charCodeAt(0) < 0x20 || c === "\x7f" || " ~^:?*[\\".includes(c))) return false;
  return name.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
}
const gitRef = branded<P.GitRef>("GitRef", isBranchRef);

function cpIndex(v: unknown, p: string): P.CpIndex {
  const n = uint(v, p);
  if (n < 1 || n > 15) fail(p, `CpIndex ${n} is not 1 to 15`);
  return n as P.CpIndex;
}

function asId<T>(parse: (v: unknown, p: string) => T) {
  return (s: string): T => parse(s, "id");
}

/** Constructors for branded ids. Each throws `ParseError` on an invalid string. */
export const ids = {
  session: asId(sessionId),
  node: asId(nodeId),
  device: asId(deviceId),
  event: asId(eventId),
  toolCall: asId(toolCallId),
  request: asId(requestId),
  harness: asId(harnessId),
  provider: asId(providerId),
  skill: asId(skillName),
  mcpServer: asId(mcpServerName),
  env: asId(envName),
  rule: asId(ruleId),
  agent: asId(agentName),
  profile: asId(profileName),
  a2a: asId(a2aName),
  hubCall: asId(hubCallId),
  cp: asId(cpId),
  object: asId(objectName),
  repo: asId(repoName),
  gitRef: asId(gitRef),
  sha1: asId(sha1),
  source: asId(sourceName),
  workItem: asId(workItemId),
  set: asId(setId),
};

function actor(v: unknown, path: string): P.Actor {
  const o = obj(v, path);
  const kind = str(o.kind, `${path}.kind`);
  switch (kind) {
    case "user":
      return { kind, device: deviceId(o.device, `${path}.device`) };
    case "agent":
      return { kind, harness: harnessId(o.harness, `${path}.harness`) };
    case "node":
      return { kind, node: nodeId(o.node, `${path}.node`) };
    case "control_plane":
      return { kind };
    default:
      return fail(`${path}.kind`, `unknown actor kind ${JSON.stringify(kind)}`);
  }
}

function repoBase(v: unknown, path: string): P.RepoBase {
  const s = str(v, path);
  if (isBranchRef(s) || /^[0-9a-f]{40}$/.test(s)) return s as P.RepoBase;
  return fail(path, "expected a branch ref or a 40-hex commit");
}

function repoRef(v: unknown, path: string): P.RepoRef {
  const o = obj(v, path);
  const provider = str(o.provider, `${path}.provider`);
  const node = () => nodeId(o.node, `${path}.node`);
  switch (provider) {
    case "node_local":
    case "container":
      return { provider, node: node(), name: str(o.name, `${path}.name`) };
    case "session_fork":
    case "session_share":
      return { provider, node: node(), parent: sessionId(o.parent, `${path}.parent`) };
    case "remote":
      if (o.node !== undefined) fail(`${path}.node`, "a remote workspace names no node");
      return { provider, repo: repoName(o.repo, `${path}.repo`), base: repoBase(o.base, `${path}.base`) };
    case "dolt":
      return { provider, node: node(), db: doltDb(o.db, `${path}.db`) };
    default:
      return fail(`${path}.provider`, `unknown provider ${JSON.stringify(provider)}`);
  }
}

export const WORKSPACE_PROVIDERS: readonly P.WorkspaceProviderId[] = ["git-worktree", "repo", "container", "dolt"];
const workspaceProvider = oneOf<P.WorkspaceProviderId>(WORKSPACE_PROVIDERS);
/** `PROVIDER_OF` (§1.7): the one table from a workspace to its provider. */
export const PROVIDER_OF: Record<P.RepoRef["provider"], P.WorkspaceProviderId> = {
  node_local: "git-worktree",
  session_fork: "git-worktree",
  session_share: "git-worktree",
  remote: "repo",
  container: "container",
  dolt: "dolt",
};

function workspaceInfo(v: unknown, p: string): P.WorkspaceInfo {
  const o = obj(v, p);
  return { provider: workspaceProvider(o.provider, `${p}.provider`), ready: bool(o.ready, `${p}.ready`), detail: nullable(o.detail, `${p}.detail`, str) };
}

export const EFFORTS: readonly P.Effort[] = ["low", "medium", "high", "max"];
const effort = oneOf<P.Effort>(EFFORTS);
const verdict = oneOf<P.Verdict>(["allow", "deny", "ask"]);

function harnessProbe(v: unknown, p: string): P.HarnessProbe {
  const o = obj(v, p);
  return {
    attempt: uint(o.attempt, `${p}.attempt`),
    next_at: nullable(o.next_at, `${p}.next_at`, timestamp),
    last_error: nullable(o.last_error, `${p}.last_error`, str),
  };
}

const loginProvider = oneOf<P.LoginProvider>(LOGIN_PROVIDERS);
const loginState = oneOf<P.LoginState>(["signed_in", "signed_out", "expired", "not_eligible", "unavailable", "no_sandbox", "sandbox_failed"]);
const loginRefusal = oneOf<P.LoginRefusal>([
  "forbidden_by_policy",
  "node_too_old",
  "busy",
  "signed_out",
  "expired",
  "not_eligible",
  "unavailable",
  "no_sandbox",
  "sandbox_failed",
  "unsandboxed_sessions_live",
  "already_signed_in",
  "locked",
  "excludes_other_login",
]);
const capScope = oneOf<P.CapScope>(["turn", "hour"]);
const loginDetail = oneOf<P.LoginDetail>(["locked", "key_gone", "refresh_stopped", "backoff", "revoke_failed"]);
const loginCallId = branded<P.LoginCallId>("LoginCallId", (s) => ULID.test(s));

function modelSource(v: unknown, p: string): P.ModelSource {
  const o = obj(v, p);
  const kind = str(o.kind, `${p}.kind`);
  switch (kind) {
    case "gateway":
      return { kind };
    case "login":
      return { kind, provider: loginProvider(o.provider, `${p}.provider`) };
    default:
      return fail(`${p}.kind`, `unknown model source ${JSON.stringify(kind)}`);
  }
}

function apiHelpers(v: unknown, p: string): P.ApiHelpers {
  const o = obj(v, p);
  const kind = str(o.kind, `${p}.kind`);
  if (kind === "disabled") return { kind };
  if (kind === "enabled") {
    const amount = uint(o.max_helper_nanousd, `${p}.max_helper_nanousd`);
    return { kind, max_helper_nanousd: amount };
  }
  return fail(`${p}.kind`, "unknown API helper authorization");
}

function loginFailure(v: unknown, p: string): P.LoginFailure {
  const o = obj(v, p);
  const kind = str(o.kind, `${p}.kind`);
  switch (kind) {
    case "expired":
    case "signed_out":
    case "off":
    case "sandbox_failed":
    case "not_eligible":
    case "unavailable":
      return { kind };
    case "rate_limited":
      return { kind, until: nullable(o.until, `${p}.until`, timestamp) };
    case "call_cap":
      return { kind, scope: capScope(o.scope, `${p}.scope`), until: nullable(o.until, `${p}.until`, timestamp) };
    case "unsupported_request":
      return { kind, param: str(o.param, `${p}.param`) };
    default:
      return fail(`${p}.kind`, `unknown login failure ${JSON.stringify(kind)}`);
  }
}

function loginAction(v: unknown, p: string): P.LoginAction {
  const o = obj(v, p);
  const kind = str(o.kind, `${p}.kind`);
  if (kind === "sign_out" || kind === "check") return { kind };
  return fail(`${p}.kind`, `unknown login action ${JSON.stringify(kind)}`);
}

function setLoginOutcome(v: unknown, p: string): P.SetLoginOutcome {
  const o = obj(v, p);
  const kind = str(o.kind, `${p}.kind`);
  switch (kind) {
    case "ok":
      return { kind, revoke_failed: o.revoke_failed === undefined ? false : bool(o.revoke_failed, `${p}.revoke_failed`) };
    case "refused":
      return { kind, why: loginRefusal(o.why, `${p}.why`) };
    default:
      return fail(`${p}.kind`, `unknown login outcome ${JSON.stringify(kind)}`);
  }
}

/** A harness's offers: every pair is in the login policy, a provider is offered once, and `models` is empty exactly when the state is not `signed_in`. */
function loginOffers(v: unknown, p: string, harness: P.HarnessId): P.LoginOffer[] {
  const offers = arr(v, p, (x, xp): P.LoginOffer => {
    const o = obj(x, xp);
    return { provider: loginProvider(o.provider, `${xp}.provider`), state: loginState(o.state, `${xp}.state`), models: arr(o.models, `${xp}.models`, str) };
  });
  offers.forEach((offer, i) => {
    if (!loginPairAllowed(offer.provider, harness)) fail(`${p}[${i}]`, `the login policy has no ${offer.provider} on ${harness}`);
    if (offers.slice(0, i).some((o) => o.provider === offer.provider)) fail(`${p}[${i}]`, `${offer.provider} is offered twice`);
    if ((offer.state === "signed_in") === (offer.models.length === 0)) fail(`${p}[${i}]`, "models must be non-empty exactly when the state is signed_in");
  });
  return offers;
}

function capabilities(v: unknown, path: string): P.NodeCapabilities {
  const o = obj(v, path);
  const g = obj(o.gateway, `${path}.gateway`);
  return pick({
    features: nullable(o.features, `${path}.features`, (x, xp) => arr(x, xp, str)),
    max_live_sessions: nullable(o.max_live_sessions, `${path}.max_live_sessions`, uint),
    workspaces: nullable(o.workspaces, `${path}.workspaces`, (x, xp) => arr(x, xp, workspaceInfo)),
    os: str(o.os, `${path}.os`),
    harnesses: arr(o.harnesses, `${path}.harnesses`, (h, p): P.HarnessInfo => {
      const x = obj(h, p);
      const id = harnessId(x.id, `${p}.id`);
      const logins = x.logins === undefined ? [] : loginOffers(x.logins, `${p}.logins`, id);
      return pick({
        id,
        version: str(x.version, `${p}.version`),
        adapter_version: str(x.adapter_version, `${p}.adapter_version`),
        models: arr(x.models, `${p}.models`, str),
        efforts: arr(x.efforts, `${p}.efforts`, effort),
        state: oneOf<P.HarnessState>(["ready", "not_installed", "broken"])(x.state, `${p}.state`),
        detail: nullable(x.detail, `${p}.detail`, str),
        approval_model: oneOf<P.ApprovalModel>(["per_tool", "escalation_only", "none"])(x.approval_model, `${p}.approval_model`),
        auth: oneOf<P.AuthMode>(["gateway_api_key", "harness_login"])(x.auth, `${p}.auth`),
        probe: nullable(x.probe, `${p}.probe`, harnessProbe),
        logins: logins.length === 0 ? undefined : logins,
      }, ["probe", "logins"]);
    }),
    gateway: {
      models: arr(g.models, `${path}.gateway.models`, (m, p): P.GatewayModel => {
        const x = obj(m, p);
        return {
          id: str(x.id, `${p}.id`),
          provider: providerId(x.provider, `${p}.provider`),
          available: bool(x.available, `${p}.available`),
          ...(x.display_name == null ? {} : { display_name: str(x.display_name, `${p}.display_name`) }),
          ...(x.upstream_model == null ? {} : { upstream_model: str(x.upstream_model, `${p}.upstream_model`) }),
          ...(x.required_request_reserve_nanousd == null ? {} : { required_request_reserve_nanousd: uint(x.required_request_reserve_nanousd, `${p}.required_request_reserve_nanousd`) }),
          price: nullable(x.price, `${p}.price`, (q, qp) => {
            const y = obj(q, qp);
            return {
              input_cache_miss_nanousd_per_mtok: uint(y.input_cache_miss_nanousd_per_mtok, `${qp}.input_cache_miss_nanousd_per_mtok`),
              output_nanousd_per_mtok: uint(y.output_nanousd_per_mtok, `${qp}.output_nanousd_per_mtok`),
              tiered: bool(y.tiered, `${qp}.tiered`),
            };
          }),
        };
      }),
    },
  }, ["features", "max_live_sessions", "workspaces"]);
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const utf8Len = (s: string) => new TextEncoder().encode(s).length;
export const MAX_SKILL_FILE_BYTES = 64 << 10;

/** §1.9 path rules; mirrors `skill_path_problem` in registry.rs. */
export function skillPathProblem(s: string): string | null {
  if (s.includes("\\") || CONTROL.test(s)) return "backslash or control character";
  if (s.startsWith("/")) return "absolute path";
  const parts = s.split("/");
  if (parts.some((c) => c === "" || c === "." || c === "..")) return "empty, . or .. component";
  if (parts.some((c) => utf8Len(c) > 255)) return "component over 255 bytes";
  if (parts[0] === ".alethio") return "under .alethio/";
  return null;
}

/** Case folding for path collisions; mirrors `fold_path`. */
export const foldPath = (s: string) => s.toUpperCase().toLowerCase();

function unique(names: string[], path: string, what: string): void {
  const seen = new Set<string>();
  for (const n of names) {
    if (seen.has(n)) fail(path, `duplicate ${what} ${n}`);
    seen.add(n);
  }
}

function strArg(check: (s: string) => string | null) {
  return (v: unknown, path: string): string => {
    const s = str(v, path);
    const why = check(s);
    if (why) fail(path, why);
    return s;
  };
}

const skillPath = strArg(skillPathProblem);
const instructionName = strArg((s) => {
  const n = [...s].length;
  return n >= 1 && n <= 64 && !CONTROL.test(s) && !s.includes("/") ? null : "invalid instruction name";
});
const absoluteCommand = strArg((s) => (s.startsWith("/") && !s.includes("\u0000") ? null : "command must be an absolute path"));
const nonEmpty = strArg((s) => (s ? null : "empty"));
const harnessList = (v: unknown, p: string) => nullable(v, p, (x, xp) => arr(x, xp, harnessId));

const REGISTRY_ITEMS: Record<string, (o: Obj, p: string) => P.RegistryItem> = {
  skill: (o, p) => {
    const files = o.files === undefined ? [] : arr(o.files, `${p}.files`, (f, fp): P.SkillFile => {
      const x = obj(f, fp);
      const content = str(x.content, `${fp}.content`);
      if (utf8Len(content) > MAX_SKILL_FILE_BYTES) fail(`${fp}.content`, "skill file over 64 KiB");
      return { path: skillPath(x.path, `${fp}.path`), content };
    });
    unique(["skill.md", ...files.map((f) => foldPath(f.path))], p, "skill file path after case folding");
    return { kind: "skill", name: skillName(o.name, `${p}.name`), description: str(o.description, `${p}.description`), body: str(o.body, `${p}.body`), files };
  },
  instruction: (o, p) => ({ kind: "instruction", name: instructionName(o.name, `${p}.name`), body: str(o.body, `${p}.body`), harnesses: harnessList(o.harnesses, `${p}.harnesses`) }),
  mcp_server: (o, p) => {
    const env = o.env === undefined ? [] : arr(o.env, `${p}.env`, (x, xp): [P.EnvName, string] => {
      if (!Array.isArray(x) || x.length !== 2) fail(xp, "expected [name, value]");
      return [envName(x[0], `${xp}[0]`), str(x[1], `${xp}[1]`)];
    });
    const secret_env = o.secret_env === undefined ? [] : arr(o.secret_env, `${p}.secret_env`, envName);
    const item: P.RegistryItem = {
      kind: "mcp_server",
      name: mcpServerName(o.name, `${p}.name`),
      command: absoluteCommand(o.command, `${p}.command`),
      args: o.args === undefined ? [] : arr(o.args, `${p}.args`, str),
      env,
      secret_env,
    };
    unique([...env.map(([n]) => n), ...secret_env], p, "env name");
    return item;
  },
  tool_policy: (o, p) => {
    if (o.name !== "default") fail(`${p}.name`, 'tool_policy name must be "default"');
    const rules = arr(o.rules, `${p}.rules`, toolRule);
    const item: P.RegistryItem = { kind: "tool_policy", name: "default", rules, default_verdict: oneOf<P.DefaultVerdict>(["allow", "deny"])(o.default_verdict, `${p}.default_verdict`) };
    unique(rules.map((r) => r.id), p, "rule id");
    return item;
  },
  profile: (o, p) => {
    const tool_rules = o.tool_rules === undefined ? [] : arr(o.tool_rules, `${p}.tool_rules`, toolRule);
    if (tool_rules.some((r) => r.verdict !== "deny")) fail(`${p}.tool_rules`, "profile tool rules can only deny");
    unique(tool_rules.map((r) => r.id), p, "rule id");
    return {
      kind: "profile",
      name: profileName(o.name, `${p}.name`),
      role: str(o.role, `${p}.role`),
      harness: nullable(o.harness, `${p}.harness`, harnessId),
      model: nullable(o.model, `${p}.model`, str),
      effort: nullable(o.effort, `${p}.effort`, effort),
      skills: nullable(o.skills, `${p}.skills`, (x, xp) => arr(x, xp, skillName)),
      tool_rules,
      budget: nullable(o.budget, `${p}.budget`, budget),
    };
  },
  a2a_endpoint: (o, p) => {
    const max_live_trees = nullable(o.max_live_trees, `${p}.max_live_trees`, uint);
    if (max_live_trees !== null && (max_live_trees < 1 || max_live_trees > 8)) fail(`${p}.max_live_trees`, "max_live_trees must be 1 to 8");
    return {
      kind: "a2a_endpoint",
      name: a2aName(o.name, `${p}.name`),
      profile: profileName(o.profile, `${p}.profile`),
      node: nodeId(o.node, `${p}.node`),
      description: str(o.description, `${p}.description`),
      skills: o.skills === undefined ? [] : arr(o.skills, `${p}.skills`, (x, xp) => {
        const y = obj(x, xp);
        return { id: str(y.id, `${xp}.id`), name: str(y.name, `${xp}.name`), description: str(y.description, `${xp}.description`) };
      }),
      limits: nullable(o.limits, `${p}.limits`, treeLimits),
      approval_floor: nullable(o.approval_floor, `${p}.approval_floor`, approvalFloor),
      allow_tools: o.allow_tools === undefined ? [] : arr(o.allow_tools, `${p}.allow_tools`, mcpServerName),
      max_live_trees,
    };
  },
  a2a_agent: (o, p) => {
    const card_url = str(o.card_url, `${p}.card_url`);
    if (!/^https?:\/\//.test(card_url)) fail(`${p}.card_url`, "card_url must be http(s)");
    return { kind: "a2a_agent", name: a2aName(o.name, `${p}.name`), card_url, auth: oneOf<P.A2aAuth>(["none", "bearer_secret"])(o.auth, `${p}.auth`) };
  },
  github_source: (o, p) => {
    const repo = str(o.repo, `${p}.repo`);
    const i = repo.indexOf("/");
    const part = (x: string) => x.length >= 1 && x.length <= 100 && /^[A-Za-z0-9._-]+$/.test(x);
    if (i < 0 || !part(repo.slice(0, i)) || !part(repo.slice(i + 1))) fail(`${p}.repo`, `repo is owner/name, got ${JSON.stringify(repo)}`);
    const events = arr(o.events, `${p}.events`, githubEvent);
    if (events.length === 0 || events.length > 2 || (events.length === 2 && events[0] === events[1])) fail(`${p}.events`, "events lists each event at most once, at least one");
    const trigger = str(o.trigger, `${p}.trigger`);
    if (utf8Len(trigger) < 1 || utf8Len(trigger) > 32 || CONTROL.test(trigger)) fail(`${p}.trigger`, "trigger is 1 to 32 bytes");
    return { kind: "github_source", name: sourceName(o.name, `${p}.name`), repo, events, trigger, allow_authors: arr(o.allow_authors, `${p}.allow_authors`, str) };
  },
};

export const REGISTRY_KINDS = Object.keys(REGISTRY_ITEMS) as P.RegistryItem["kind"][];

function registryItem(v: unknown, path: string): P.RegistryItem {
  const o = obj(v, path);
  const kind = str(o.kind, `${path}.kind`);
  const parse = REGISTRY_ITEMS[kind];
  if (!parse) fail(`${path}.kind`, `unknown registry kind ${JSON.stringify(kind)}`);
  return parse(o, path);
}

function registrySnapshot(v: unknown, path: string): P.RegistrySnapshot {
  const o = obj(v, path);
  return { version: registryVersion(o.version, `${path}.version`), sha256: str(o.sha256, `${path}.sha256`), items: arr(o.items, `${path}.items`, registryItem) };
}

const relativePath = strArg((s) => (s === "" || s.startsWith("/") || s.split("/").some((c) => c === "" || c === "..") ? `expected a relative path: ${JSON.stringify(s)}` : null));
const nullableUint = (v: unknown, p: string) => nullable(v, p, uint);

const channel = oneOf<P.Channel>(["answer", "thought"]);
const toolOp = oneOf<P.ToolOp>(["create", "patch"]);
const toolStatus = oneOf<P.ToolStatus>(["pending", "in_progress", "completed", "failed"]);
const toolResultStatus = oneOf<P.ToolResultStatus>(["completed", "failed"]);
const permissionKind = oneOf<P.PermissionKind>(["allow_once", "allow_always", "reject_once", "reject_always"]);
const statusState = oneOf<P.StatusState>(["queued", "starting", "running", "idle", "done", "failed", "cancelled"]);
const sessionState = oneOf<P.SessionState>(["queued", "starting", "running", "awaiting_approval", "idle", "done", "failed", "cancelled"]);
const pairKind = oneOf<P.PairKind>(["device", "node", "viewer", "desktop"]);
const deviceScope = oneOf<P.DeviceScope>(["full", "view"]);
const permission = oneOf<P.Permission>(["read", "act", "approve", "grant", "settings"]);
const busyWhy = oneOf<P.BusyWhy>(["turn", "descendants"]);

function u32(v: unknown, path: string): number {
  const n = uint(v, path);
  if (n > 0xffff_ffff) fail(path, "expected a u32");
  return n;
}

/** M5.1: a device credential's permissions, sorted by name with no duplicates. */
function permissionSet(v: unknown, path: string): P.Permission[] {
  const ps = arr(v, path, permission);
  for (let i = 1; i < ps.length; i++) if (ps[i - 1]! >= ps[i]!) fail(path, "permissions must be sorted by name with no duplicates");
  return ps;
}

const PAIRING_CODE = /^\d{4}-\d{12}$/;
export const MAX_MESSAGE_BYTES = 32_768;

function conversationInfo(v: unknown, p: string): P.ConversationInfo {
  const o = obj(v, p);
  return { turn: u32(o.turn, `${p}.turn`), max_turns: u32(o.max_turns, `${p}.max_turns`), ends_at: timestamp(o.ends_at, `${p}.ends_at`) };
}

const secretStoreKind = oneOf<P.SecretStoreKind>(["keychain", "secret_service"]);
const approvalsAt = oneOf<P.ApprovalsAt>(["here", "phone_only"]);

function viewReason(v: unknown, p: string): P.ViewReason {
  const o = obj(v, p);
  const t = str(o.t, `${p}.t`);
  if (t === "no_secret_store") return { t, detail: str(o.detail, `${p}.detail`) };
  if (t === "store_refused") return { t, store: secretStoreKind(o.store, `${p}.store`), detail: str(o.detail, `${p}.detail`) };
  if (t === "chosen") return { t };
  return fail(`${p}.t`, `unknown view reason ${JSON.stringify(t)}`);
}

function credentialView(v: unknown): P.CredentialView {
  const o = obj(v, "$");
  const t = str(o.t, "$.t");
  switch (t) {
    case "checking":
      return { t };
    case "full":
      return { t, device: deviceId(o.device, "$.device"), store: secretStoreKind(o.store, "$.store"), approvals: approvalsAt(o.approvals, "$.approvals") };
    case "view":
      return { t, device: deviceId(o.device, "$.device"), reason: viewReason(o.reason, "$.reason") };
    case "needs_code":
    case "failed":
      return { t, reason: str(o.reason, "$.reason") };
    default:
      return fail("$.t", `unknown credential view ${JSON.stringify(t)}`);
  }
}
function signIn(v: unknown, p: string): P.SignIn {
  const o = obj(v, p);
  const t = str(o.t, `${p}.t`);
  if (t === "browser") return { t, url: str(o.url, `${p}.url`) };
  if (t === "idle") return { t };
  return fail(`${p}.t`, `unknown sign-in ${JSON.stringify(t)}`);
}

const phoneState = oneOf<P.PhoneState>(["unpaired", "paired", "locked"]);

function approvalDecision(v: unknown, path: string): P.ApprovalDecision {
  const o = obj(v, path);
  return {
    request_id: requestId(o.request_id, `${path}.request_id`),
    outcome: oneOf<P.ApprovalOutcome>(["selected"])(o.outcome, `${path}.outcome`),
    option_id: str(o.option_id, `${path}.option_id`),
  };
}

function toolFields(o: Obj, path: string) {
  return {
    tool_call_id: toolCallId(o.tool_call_id, `${path}.tool_call_id`),
    op: toolOp(o.op, `${path}.op`),
    title: nullable(o.title, `${path}.title`, str),
    kind: nullable(o.kind, `${path}.kind`, str),
    raw_input: o.raw_input,
    content: o.content,
    raw: present(o.raw, `${path}.raw`),
  };
}

const TOOL_OPTIONAL = ["title", "kind", "status", "raw_input", "content"] as const;

const workspaceMode = oneOf<P.WorkspaceMode>(["fork", "share"]);
const approvalFloor = oneOf<P.ApprovalFloor>(["per_tool", "escalation", "none"]);
const closeReason = oneOf<P.CloseReason>(["done", "accepted", "escalated", "cancelled", "killed", "limit", "failed"]);

function budget(v: unknown, p: string): P.Budget {
  const o = obj(v, p);
  return { tokens: nullableUint(o.tokens, `${p}.tokens`), nanousd: nullableUint(o.nanousd, `${p}.nanousd`), wall_ms: nullableUint(o.wall_ms, `${p}.wall_ms`) };
}

function treeLimits(v: unknown, p: string): P.TreeLimits {
  const o = obj(v, p);
  const n = (k: string) => uint(o[k], `${p}.${k}`);
  return {
    budget: budget(o.budget, `${p}.budget`),
    max_depth: n("max_depth"),
    max_fanout: n("max_fanout"),
    max_agents: n("max_agents"),
    max_pair_rounds: n("max_pair_rounds"),
    max_turns: n("max_turns"),
    send_back_rounds: n("send_back_rounds"),
    stuck_after_ms: n("stuck_after_ms"),
    coordination_budget_pct: n("coordination_budget_pct"),
  };
}

function promptOrigin(v: unknown, p: string): P.PromptOrigin {
  const o = obj(v, p);
  const kind = str(o.kind, `${p}.kind`);
  switch (kind) {
    case "human":
      return { kind };
    case "brief":
      return { kind, parent: sessionId(o.parent, `${p}.parent`) };
    case "send_back":
      return { kind, round: uint(o.round, `${p}.round`) };
    case "wake":
      return { kind, reason: str(o.reason, `${p}.reason`) };
    case "a2a":
      return { kind, endpoint: a2aName(o.endpoint, `${p}.endpoint`) };
    default:
      return fail(`${p}.kind`, `unknown prompt origin ${JSON.stringify(kind)}`);
  }
}

function toolRule(r: unknown, rp: string): P.ToolRule {
  const x = obj(r, rp);
  const server = str(x.server, `${rp}.server`);
  if (server !== "*") mcpServerName(server, `${rp}.server`);
  return { id: ruleId(x.id, `${rp}.id`), server, tool: nonEmpty(x.tool, `${rp}.tool`), harnesses: harnessList(x.harnesses, `${rp}.harnesses`), verdict: verdict(x.verdict, `${rp}.verdict`) };
}

function agentSetup(v: unknown, p: string): P.AgentSetup {
  const o = obj(v, p);
  return {
    ...(o.required_api_lease === undefined ? {} : { required_api_lease: bool(o.required_api_lease, `${p}.required_api_lease`) }),
    root: sessionId(o.root, `${p}.root`),
    parent: nullable(o.parent, `${p}.parent`, sessionId),
    name: agentName(o.name, `${p}.name`),
    depth: uint(o.depth, `${p}.depth`),
    profile: nullable(o.profile, `${p}.profile`, profileName),
    role: nullable(o.role, `${p}.role`, str),
    skills: nullable(o.skills, `${p}.skills`, (x, xp) => arr(x, xp, skillName)),
    brief_md: nullable(o.brief_md, `${p}.brief_md`, str),
    checks: arr(o.checks, `${p}.checks`, (c, cp) => {
      const x = obj(c, cp);
      return { criterion: str(x.criterion, `${cp}.criterion`), kind: oneOf<P.FileCheckKind>(["file_exists", "file_contains"])(x.kind, `${cp}.kind`), path: skillPath(x.path, `${cp}.path`), text: nullable(x.text, `${cp}.text`, str) };
    }),
    limits: (() => {
      const l = obj(o.limits, `${p}.limits`);
      return { tokens: nullableUint(l.tokens, `${p}.limits.tokens`), nanousd: nullableUint(l.nanousd, `${p}.limits.nanousd`) };
    })(),
    floor: approvalFloor(o.floor, `${p}.floor`),
    deny: arr(o.deny, `${p}.deny`, toolRule),
    tools: arr(o.tools, `${p}.tools`, (t, tp) => {
      const x = obj(t, tp);
      return { server: mcpServerName(x.server, `${tp}.server`), tool: str(x.tool, `${tp}.tool`), description: str(x.description, `${tp}.description`), input_schema: present(x.input_schema, `${tp}.input_schema`) };
    }),
  };
}

/** The one table from wire `type` to payload parser. Mirrors `EventBody::from_parts`. */
const githubEvent = oneOf<P.GithubEvent>(["issue_comment", "pull_request_review_comment"]);
const epochMode = oneOf<P.EpochMode>(["initial", "handoff", "force"]);

function pushedRef(v: unknown, p: string): P.PushedRef {
  const o = obj(v, p);
  return { repo: repoName(o.repo, `${p}.repo`), ref: gitRef(o.ref, `${p}.ref`), commit: sha1(o.commit, `${p}.commit`) };
}

const BODIES = new Map<string, (v: unknown, path: string) => unknown>([
  ["epoch", (v, p): P.EpochMarker => {
    const o = obj(v, p);
    return pick({
      epoch: epoch(o.epoch, `${p}.epoch`),
      primary: str(o.primary, `${p}.primary`),
      mode: nullable(o.mode, `${p}.mode`, epochMode),
      previous: nullable(o.previous, `${p}.previous`, epoch),
    }, ["mode", "previous"]);
  }],
  ["prompt", (v, p): P.PromptPayload => {
    const o = obj(v, p);
    return pick({ text: str(o.text, `${p}.text`), origin: nullable(o.origin, `${p}.origin`, promptOrigin), notices: nullable(o.notices, `${p}.notices`, (n, np) => {
      const x = obj(n, np);
      return { pings: arr(x.pings, `${np}.pings`, seq), messages: arr(x.messages, `${np}.messages`, str) };
    }) }, ["origin", "notices"]);
  }],
  ["cancel_request", (v, p): P.CancelRequestPayload => (obj(v, p), {})],
  ["message_chunk", (v, p): P.MessageChunk => {
    const o = obj(v, p);
    const m = {
      channel: channel(o.channel, `${p}.channel`),
      text: str(o.text, `${p}.text`),
      parts: uint(o.parts, `${p}.parts`),
      meta: arr(o.meta, `${p}.meta`, json),
    };
    if (m.parts < 1 || m.meta.length !== m.parts) fail(p, `parts=${m.parts} but meta has ${m.meta.length}`);
    return m;
  }],
  ["tool_call", (v, p): P.ToolCallPatch => {
    const o = obj(v, p);
    return pick({ ...toolFields(o, p), status: nullable(o.status, `${p}.status`, toolStatus), native_subagent: nullable(o.native_subagent, `${p}.native_subagent`, bool) }, [...TOOL_OPTIONAL, "native_subagent"]);
  }],
  ["tool_result", (v, p): P.ToolResult => {
    const o = obj(v, p);
    return pick({ ...toolFields(o, p), status: toolResultStatus(o.status, `${p}.status`) }, TOOL_OPTIONAL);
  }],
  ["usage", (v, p): P.Usage => {
    const o = obj(v, p);
    return {
      used: uint(o.used, `${p}.used`),
      size: uint(o.size, `${p}.size`),
      served_model: nullable(o.served_model, `${p}.served_model`, str),
      harness_cost: nullable(o.harness_cost, `${p}.harness_cost`, (c, cp) => {
        const x = obj(c, cp);
        return { amount: f64(x.amount, `${cp}.amount`), currency: str(x.currency, `${cp}.currency`) };
      }),
      raw: present(o.raw, `${p}.raw`),
    };
  }],
  ["approval_request", (v, p): P.ApprovalRequest => {
    const o = obj(v, p);
    return {
      request_id: requestId(o.request_id, `${p}.request_id`),
      tool_call_id: toolCallId(o.tool_call_id, `${p}.tool_call_id`),
      options: arr(o.options, `${p}.options`, (x, xp) => {
        const opt = obj(x, xp);
        return {
          option_id: str(opt.option_id, `${xp}.option_id`),
          kind: permissionKind(opt.kind, `${xp}.kind`),
          name: str(opt.name, `${xp}.name`),
        };
      }),
      raw: present(o.raw, `${p}.raw`),
    };
  }],
  ["approval", approvalDecision],
  ["workspace", (v, p): P.Checkpoint => {
    const o = obj(v, p);
    const t = obj(o.trailers, `${p}.trailers`);
    const vcs = nullable(o.vcs, `${p}.vcs`, oneOf<P.Vcs>(["git", "dolt"]));
    const commitOf = vcs === "dolt" ? doltHash : gitSha;
    return pick({
      op: oneOf<P.CheckpointOp>(["checkpoint"])(o.op, `${p}.op`),
      node: nodeId(o.node, `${p}.node`),
      repo: repoRef(o.repo, `${p}.repo`),
      branch: str(o.branch, `${p}.branch`),
      commit: commitOf(o.commit, `${p}.commit`) as string,
      parent: commitOf(o.parent, `${p}.parent`) as string,
      files_changed: uint(o.files_changed, `${p}.files_changed`),
      agent_commits: uint(o.agent_commits, `${p}.agent_commits`),
      trailers: {
        agent_session: sessionId(t.agent_session, `${p}.trailers.agent_session`),
        causation_id: eventId(t.causation_id, `${p}.trailers.causation_id`),
        harness: harnessId(t.harness, `${p}.trailers.harness`),
        model: str(t.model, `${p}.trailers.model`),
      },
      vcs,
      pushed: nullable(o.pushed, `${p}.pushed`, pushedRef),
    }, ["vcs", "pushed"]);
  }],
  ["status", (v, p): P.StatusChange => {
    const o = obj(v, p);
    return pick(
      {
        state: statusState(o.state, `${p}.state`),
        stop_reason: nullable(o.stop_reason, `${p}.stop_reason`, str),
        detail: nullable(o.detail, `${p}.detail`, str),
        turn: nullable(o.turn, `${p}.turn`, uint),
        login: nullable(o.login, `${p}.login`, loginFailure),
      },
      ["stop_reason", "detail", "turn", "login"],
    );
  }],
  ["harness_update", (v, p): P.HarnessUpdate => {
    const o = obj(v, p);
    return { acp_kind: str(o.acp_kind, `${p}.acp_kind`), raw: present(o.raw, `${p}.raw`) };
  }],
  ["error", (v, p): P.ErrorPayload => {
    const o = obj(v, p);
    return { where: str(o.where, `${p}.where`), message: str(o.message, `${p}.message`), raw: json(o.raw) };
  }],
  ["model_call", (v, p): P.ModelCall => {
    const o = obj(v, p);
    return pick({
      call_id: modelCallId(o.call_id, `${p}.call_id`),
      wire: oneOf<P.Wire>(["anthropic_messages", "openai_responses"])(o.wire, `${p}.wire`),
      provider: providerId(o.provider, `${p}.provider`),
      requested_model: str(o.requested_model, `${p}.requested_model`),
      upstream_model: str(o.upstream_model, `${p}.upstream_model`),
      served_model: nullable(o.served_model, `${p}.served_model`, str),
      stream: bool(o.stream, `${p}.stream`),
      request_effort: nullable(o.request_effort, `${p}.request_effort`, str),
      request_tools: arr(o.request_tools, `${p}.request_tools`, str),
      status: uint(o.status, `${p}.status`),
      outcome: oneOf<P.ModelCallOutcome>(["ok", "upstream_error", "client_aborted", "gateway_error", "rejected_revoked", "rejected_limit", "rejected_budget", "rejected_scope", "rejected_peer"])(o.outcome, `${p}.outcome`),
      partial: bool(o.partial, `${p}.partial`),
      tokens: nullable(o.tokens, `${p}.tokens`, (t, tp): P.TokenCounts => {
        const x = obj(t, tp);
        return {
          input_total: uint(x.input_total, `${tp}.input_total`),
          input_cache_hit: uint(x.input_cache_hit, `${tp}.input_cache_hit`),
          input_cache_miss: uint(x.input_cache_miss, `${tp}.input_cache_miss`),
          input_cache_write: uint(x.input_cache_write, `${tp}.input_cache_write`),
          output: uint(x.output, `${tp}.output`),
          reasoning: nullableUint(x.reasoning, `${tp}.reasoning`),
        };
      }),
      cost: nullable(o.cost, `${p}.cost`, (c, cp): P.Cost => {
        const x = obj(c, cp);
        return { nanousd: uint(x.nanousd, `${cp}.nanousd`), price_id: str(x.price_id, `${cp}.price_id`), tier: oneOf<P.PriceTier>(["peak", "off_peak", "flat"])(x.tier, `${cp}.tier`) };
      }),
      usage_raw: nullable(o.usage_raw, `${p}.usage_raw`, (u, up): P.UsageRaw => {
        const x = obj(u, up);
        return {
          source: oneOf<P.UsageSource>(["body", "sse"])(x.source, `${up}.source`),
          objects: arr(x.objects, `${up}.objects`, (a, ap) => {
            const y = obj(a, ap);
            return { at: str(y.at, `${ap}.at`), usage: present(y.usage, `${ap}.usage`) };
          }),
        };
      }),
      started_at: timestamp(o.started_at, `${p}.started_at`),
      ttfb_ms: nullableUint(o.ttfb_ms, `${p}.ttfb_ms`),
      duration_ms: uint(o.duration_ms, `${p}.duration_ms`),
      request_bytes: uint(o.request_bytes, `${p}.request_bytes`),
      response_bytes: uint(o.response_bytes, `${p}.response_bytes`),
      error: nullable(o.error, `${p}.error`, str),
      upstream_request_id: nullable(o.upstream_request_id, `${p}.upstream_request_id`, str),
    }, ["upstream_request_id"]);
  }],
  ["mcp_call", (v, p): P.McpCall => {
    const o = obj(v, p);
    return {
      call_id: hubCallId(o.call_id, `${p}.call_id`),
      server: nullable(o.server, `${p}.server`, mcpServerName),
      tool: str(o.tool, `${p}.tool`),
      exposed_as: str(o.exposed_as, `${p}.exposed_as`),
      arguments: present(o.arguments, `${p}.arguments`),
      verdict: nullable(o.verdict, `${p}.verdict`, verdict),
      policy: nullable(o.policy, `${p}.policy`, (x, xp) => {
        const y = obj(x, xp);
        return { registry_version: registryVersion(y.registry_version, `${xp}.registry_version`), rule_id: nullable(y.rule_id, `${xp}.rule_id`, ruleId) };
      }),
      outcome: oneOf<P.McpCallOutcome>(["ok", "tool_error", "denied", "declined", "server_error", "unknown_tool", "timeout", "cancelled", "result_too_large", "busy", "denied_peer", "rejected_secret"])(o.outcome, `${p}.outcome`),
      result: present(o.result, `${p}.result`),
      server_pid: nullableUint(o.server_pid, `${p}.server_pid`),
      duration_ms: uint(o.duration_ms, `${p}.duration_ms`),
      error: nullable(o.error, `${p}.error`, str),
    };
  }],
  ["compiled", (v, p): P.Compiled => {
    const o = obj(v, p);
    const m = obj(o.mcp, `${p}.mcp`);
    return {
      harness: harnessId(o.harness, `${p}.harness`),
      registry_version: registryVersion(o.registry_version, `${p}.registry_version`),
      registry_sha256: str(o.registry_sha256, `${p}.registry_sha256`),
      files: arr(o.files, `${p}.files`, (f, fp) => {
        const x = obj(f, fp);
        return { path: relativePath(x.path, `${fp}.path`), sha256: str(x.sha256, `${fp}.sha256`), item: str(x.item, `${fp}.item`) };
      }),
      home_files: arr(o.home_files, `${p}.home_files`, (f, fp) => {
        const x = obj(f, fp);
        return { path: relativePath(x.path, `${fp}.path`), sha256: str(x.sha256, `${fp}.sha256`) };
      }),
      skipped: arr(o.skipped, `${p}.skipped`, (f, fp) => {
        const x = obj(f, fp);
        return { path: relativePath(x.path, `${fp}.path`), reason: oneOf<P.SkipReason>(["exists_not_generated", "symlink_in_path"])(x.reason, `${fp}.reason`) };
      }),
      mcp: {
        name: str(m.name, `${p}.mcp.name`),
        transport: oneOf<P.McpTransport>(["http", "stdio_bridge", "home_config"])(m.transport, `${p}.mcp.transport`),
        tools: arr(m.tools, `${p}.mcp.tools`, str),
        untrusted: arr(m.untrusted, `${p}.mcp.untrusted`, (u, up) => {
          const x = obj(u, up);
          return { server: mcpServerName(x.server, `${up}.server`), launch_sha256: str(x.launch_sha256, `${up}.launch_sha256`) };
        }),
        dropped: arr(m.dropped, `${p}.mcp.dropped`, (d, dp) => {
          const x = obj(d, dp);
          return { server: mcpServerName(x.server, `${dp}.server`), tool: str(x.tool, `${dp}.tool`), reason: oneOf<P.DropReason>(["name_too_long", "bad_name"])(x.reason, `${dp}.reason`) };
        }),
      },
    };
  }],
  ["spawn", (v, p): P.Spawn => {
    const o = obj(v, p);
    return {
      call_id: nullable(o.call_id, `${p}.call_id`, hubCallId),
      child: sessionId(o.child, `${p}.child`),
      name: agentName(o.name, `${p}.name`),
      profile: nullable(o.profile, `${p}.profile`, profileName),
      harness: harnessId(o.harness, `${p}.harness`),
      model: str(o.model, `${p}.model`),
      effort: nullable(o.effort, `${p}.effort`, effort),
      workspace: workspaceMode(o.workspace, `${p}.workspace`),
      budget: budget(o.budget, `${p}.budget`),
      depth: uint(o.depth, `${p}.depth`),
      floor: approvalFloor(o.floor, `${p}.floor`),
      brief_sha256: str(o.brief_sha256, `${p}.brief_sha256`),
    };
  }],
  ["result", (v, p): P.TurnResult => {
    const o = obj(v, p);
    return {
      turn: uint(o.turn, `${p}.turn`),
      text: str(o.text, `${p}.text`),
      stop_reason: str(o.stop_reason, `${p}.stop_reason`),
      checks: arr(o.checks, `${p}.checks`, (c, cp) => {
        const x = obj(c, cp);
        return { criterion: str(x.criterion, `${cp}.criterion`), ok: bool(x.ok, `${cp}.ok`), detail: nullable(x.detail, `${cp}.detail`, str) };
      }),
    };
  }],
  ["agent_message", (v, p): P.AgentMessage => {
    const o = obj(v, p);
    return {
      direction: oneOf<P.Direction>(["in", "out"])(o.direction, `${p}.direction`),
      from: obj(o.from, `${p}.from`) as Json,
      to: str(o.to, `${p}.to`),
      message: obj(o.message, `${p}.message`) as Json,
      call_id: nullable(o.call_id, `${p}.call_id`, hubCallId),
      delivered_to: arr(o.delivered_to, `${p}.delivered_to`, sessionId),
      label: nullable(o.label, `${p}.label`, str),
    };
  }],
  ["ping", (v, p): P.Ping => {
    const o = obj(v, p);
    return { from: obj(o.from, `${p}.from`) as Json, note: str(o.note, `${p}.note`), reason: oneOf<P.PingReason>(["agent", "stuck", "deadlock", "limit"])(o.reason, `${p}.reason`) };
  }],
  ["validation", (v, p): P.Validation => {
    const o = obj(v, p);
    return {
      validator: oneOf<P.ValidatorName>(["communication", "response"])(o.validator, `${p}.validator`),
      subject: obj(o.subject, `${p}.subject`) as Json,
      verdict: oneOf<P.ValidationVerdict>(["pass", "flag", "reject", "accept", "accept_unchecked", "send_back", "escalate"])(o.verdict, `${p}.verdict`),
      round: nullableUint(o.round, `${p}.round`),
      checks: arr(o.checks, `${p}.checks`, (c, cp) => {
        const x = obj(c, cp);
        return { name: str(x.name, `${cp}.name`), ok: bool(x.ok, `${cp}.ok`), detail: nullable(x.detail, `${cp}.detail`, str) };
      }),
    };
  }],
  ["board", (v, p): P.BoardOp => {
    const o = obj(v, p);
    return {
      call_id: nullable(o.call_id, `${p}.call_id`, hubCallId),
      op: str(o.op, `${p}.op`),
      key: str(o.key, `${p}.key`),
      ok: bool(o.ok, `${p}.ok`),
      refusal: nullable(o.refusal, `${p}.refusal`, str),
      version: uint(o.version, `${p}.version`),
    };
  }],
  ["swarm", (v, p): P.SwarmNotice => {
    const o = obj(v, p);
    const kind = str(o.kind, `${p}.kind`);
    switch (kind) {
      case "limit":
        return { kind, limit: str(o.limit, `${p}.limit`), scope: sessionId(o.scope, `${p}.scope`), spent: uint(o.spent, `${p}.spent`), cap: uint(o.cap, `${p}.cap`), action: str(o.action, `${p}.action`) };
      case "deadlock":
        return { kind, cycle: arr(o.cycle, `${p}.cycle`, agentName) };
      case "stuck":
        return { kind, agent: agentName(o.agent, `${p}.agent`), idle_ms: uint(o.idle_ms, `${p}.idle_ms`), pinged: nullable(o.pinged, `${p}.pinged`, agentName) };
      case "killed":
        return { kind, by: obj(o.by, `${p}.by`) as Json, subtree: arr(o.subtree, `${p}.subtree`, sessionId), reason: closeReason(o.reason, `${p}.reason`) };
      default:
        return fail(`${p}.kind`, `unknown swarm notice ${JSON.stringify(kind)}`);
    }
  }],
  ["close_request", (v, p): P.CloseRequest => {
    const o = obj(v, p);
    return { reason: closeReason(o.reason, `${p}.reason`), by: obj(o.by, `${p}.by`) as Json };
  }],
  ["placement", (v, p): P.PlacementPayload => {
    const o = obj(v, p);
    const n = obj(o.need, `${p}.need`);
    return {
      node: nodeId(o.node, `${p}.node`),
      previous: nullable(o.previous, `${p}.previous`, nodeId),
      reason: oneOf<P.PlacementReason>(["requested", "same_as_spawner", "capability", "moved_offline"])(o.reason, `${p}.reason`),
      need: {
        harness: harnessId(n.harness, `${p}.need.harness`),
        model: str(n.model, `${p}.need.model`),
        provider: workspaceProvider(n.provider, `${p}.need.provider`),
        source: n.source === undefined ? { kind: "gateway" } : modelSource(n.source, `${p}.need.source`),
      },
      candidates: arr(o.candidates, `${p}.candidates`, (c, cp): P.PlacementCandidate => {
        const x = obj(c, cp);
        return {
          node: nodeId(x.node, `${cp}.node`),
          name: str(x.name, `${cp}.name`),
          eligible: bool(x.eligible, `${cp}.eligible`),
          why: nullable(x.why, `${cp}.why`, oneOf<P.IneligibleWhy>(["harness_missing", "harness_not_ready", "workspace_missing", "workspace_not_ready", "busy", "not_allowed", "offline"])),
        };
      }),
    };
  }],
]);

function body(v: number, type: string, payload: unknown, path: string): P.EventBody {
  const parse = BODIES.get(type);
  if (v > ENVELOPE_VERSION || parse === undefined) {
    return { type: "unknown", payload: { original_type: type, original_payload: payload as Json } };
  }
  return { type, payload: parse(payload, `${path}.payload`) } as P.EventBody;
}

function envelope(o: Obj, path: string) {
  const v = uint(o.v, `${path}.v`);
  const eid = eventId(o.eid, `${path}.eid`);
  const ts = timestamp(o.ts, `${path}.ts`);
  const who = actor(o.actor, `${path}.actor`);
  const causation_id = nullable(o.causation_id, `${path}.causation_id`, eventId);
  const node_seq = nullable(o.node_seq, `${path}.node_seq`, nodeSeq);
  const type = str(o.type, `${path}.type`);
  const payload = present(o.payload, `${path}.payload`);
  if (v < 1) fail(`${path}.v`, "must be at least 1");
  return { v, eid, ts, actor: who, causation_id, node_seq, body: body(v, type, payload, path) };
}

function event(x: unknown, path: string): P.Event {
  const o = obj(x, path);
  const { body: b, ...env } = envelope(o, path);
  const placed = { seq: seq(o.seq, `${path}.seq`), epoch: epoch(o.epoch, `${path}.epoch`), session: sessionId(o.session, `${path}.session`) };
  return { ...env, ...placed, ...b };
}

function nodeEvent(x: unknown, path: string): P.NodeEvent {
  const { body: b, ...env } = envelope(obj(x, path), path);
  return { ...env, ...b };
}

/** The event types a node may write (§1.4). Everything else, `unknown` included, is forbidden. */
export function nodeMayWrite(b: P.EventBody): boolean {
  switch (b.type) {
    case "status":
      return b.payload.state !== "queued";
    case "message_chunk":
    case "tool_call":
    case "tool_result":
    case "usage":
    case "approval_request":
    case "workspace":
    case "harness_update":
    case "error":
    case "model_call":
    case "mcp_call":
    case "compiled":
    case "result":
      return true;
    default:
      return false;
  }
}

/** The context-free half of the node allow-list; mirrors `check_node_event`. */
export function checkNodeEvent(e: P.NodeEvent): string | null {
  if (!nodeMayWrite(e)) return `node may not write ${e.type}`;
  if (e.actor.kind !== "agent" && e.actor.kind !== "node") return "node events need actor agent or node";
  const origin = e.eid.slice(0, e.eid.indexOf("/"));
  if (origin === "cp") return "node eid with cp prefix";
  if (e.actor.kind === "node" && e.actor.node !== origin) return "actor node differs from eid origin";
  if (e.node_seq === null) return "node events need node_seq";
  return null;
}

const encoder = new TextEncoder();
const utf8Bytes = (s: string) => encoder.encode(s).length;

function parseText(text: string, frameLimit: boolean): unknown {
  if (frameLimit && utf8Bytes(text) > MAX_FRAME_BYTES) throw new ParseError("too_large", "frame over 1 MiB");
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new ParseError("malformed", `invalid JSON: ${(e as Error).message}`);
  }
}

function nodeToCp(v: unknown): P.NodeToCp {
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    const o = v as Obj;
    if (o.t === "events" && Array.isArray(o.events)) {
      if (o.events.length > MAX_BATCH_EVENTS) throw new ParseError("too_large", `${o.events.length} events in one batch`);
      for (const e of o.events) {
        const bytes = utf8Bytes(JSON.stringify(e));
        if (bytes > MAX_EVENT_BYTES) throw new ParseError("too_large", `event is ${bytes} bytes`);
      }
    }
  }
  const o = obj(v, "$");
  const t = str(o.t, "$.t");
  switch (t) {
    case "hello":
      return {
        t,
        protocol: uint(o.protocol, "$.protocol"),
        node: nodeId(o.node, "$.node"),
        name: str(o.name, "$.name"),
        version: str(o.version, "$.version"),
        capabilities: capabilities(o.capabilities, "$.capabilities"),
        pending_events: uint(o.pending_events, "$.pending_events"),
      };
    case "capabilities":
      return { t, capabilities: capabilities(o.capabilities, "$.capabilities") };
    case "events": {
      const frame = { t, session: sessionId(o.session, "$.session"), events: arr(o.events, "$.events", nodeEvent) };
      for (const e of frame.events) {
        const why = checkNodeEvent(e);
        if (why !== null) throw new ParseError("forbidden", `${e.eid}: ${why}`);
      }
      return frame;
    }
    case "job_ack": {
      const r = obj(o.result, "$.result");
      const ok = bool(r.ok, "$.result.ok");
      const reason = nullable(r.reason, "$.result.reason", str);
      if (!ok && reason === null) fail("$.result", "job_ack ok:false needs a reason");
      return {
        t,
        session: sessionId(o.session, "$.session"),
        seq: seq(o.seq, "$.seq"),
        result: ok ? { ok: true } : { ok: false, reason: reason as string },
      };
    }
    case "coord":
      return {
        t,
        call: hubCallId(o.call, "$.call"),
        session: sessionId(o.session, "$.session"),
        tool: str(o.tool, "$.tool"),
        args: present(o.args, "$.args"),
        fork: nullable(o.fork, "$.fork", (x, p) => {
          const f = obj(x, p);
          return { repo: repoName(f.repo, `${p}.repo`), base: sha1(f.base, `${p}.base`) };
        }),
      };
    case "budget_lease":
      return { t, root: sessionId(o.root, "$.root"), want: leaseAmount(o.want, "$.want"), held: leaseAmount(o.held, "$.held"), spent: leaseAmount(o.spent, "$.spent") };
    case "set_login_result":
      return { t, call: loginCallId(o.call, "$.call"), outcome: setLoginOutcome(o.outcome, "$.outcome") };
    default:
      return fail("$.t", `unknown frame ${JSON.stringify(t)}`);
  }
}

function leaseAmount(v: unknown, p: string): P.LeaseAmount {
  const o = obj(v, p);
  return { tokens: uint(o.tokens, `${p}.tokens`), nanousd: uint(o.nanousd, `${p}.nanousd`) };
}

function cpEndpoint(v: unknown, p: string): P.CpEndpoint {
  const o = obj(v, p);
  return { cp: cpId(o.cp, `${p}.cp`), index: cpIndex(o.index, `${p}.index`), url: str(o.url, `${p}.url`) };
}

function rejectReason(o: Obj): P.RejectReason {
  const reason = str(o.reason, "$.reason");
  switch (reason) {
    case "gap":
      return { reason, expected_node_seq: nodeSeq(o.expected_node_seq, "$.expected_node_seq") };
    case "forbidden":
    case "eid_conflict":
    case "too_large":
    case "malformed":
      return { reason, eid: nullable(o.eid, "$.eid", eventId) };
    default:
      return fail("$.reason", `unknown reason ${JSON.stringify(reason)}`);
  }
}

function job(v: unknown, path: string): P.Job {
  const o = obj(v, path);
  const kind = str(o.kind, `${path}.kind`);
  switch (kind) {
    case "start_session":
      return pick({
        kind,
        prompt: str(o.prompt, `${path}.prompt`),
        harness: harnessId(o.harness, `${path}.harness`),
        model: str(o.model, `${path}.model`),
        effort: nullable(o.effort, `${path}.effort`, effort),
        repo: repoRef(o.repo, `${path}.repo`),
        registry: registrySnapshot(o.registry, `${path}.registry`),
        agent: nullable(o.agent, `${path}.agent`, agentSetup),
        source: nullable(o.source, `${path}.source`, modelSource),
      }, ["agent", "source"]);
    case "approval_decision":
      return { kind, decision: approvalDecision(o.decision, `${path}.decision`) };
    case "cancel":
      return { kind };
    case "prompt":
      return { kind, text: str(o.text, `${path}.text`), turn: uint(o.turn, `${path}.turn`) };
    case "close":
      return { kind, reason: closeReason(o.reason, `${path}.reason`) };
    case "mirror_push":
      return { kind, repo: repoName(o.repo, `${path}.repo`), url: str(o.url, `${path}.url`), ref: gitRef(o.ref, `${path}.ref`), commit: sha1(o.commit, `${path}.commit`) };
    default:
      return fail(`${path}.kind`, `unknown job ${JSON.stringify(kind)}`);
  }
}

function cpToNode(v: unknown): P.CpToNode {
  const o = obj(v, "$");
  const t = str(o.t, "$.t");
  switch (t) {
    case "welcome":
      return pick({
        t,
        protocol: uint(o.protocol, "$.protocol"),
        node: nodeId(o.node, "$.node"),
        server_time: timestamp(o.server_time, "$.server_time"),
        cp: nullable(o.cp, "$.cp", cpId),
        endpoints: nullable(o.endpoints, "$.endpoints", (x, p) => arr(x, p, cpEndpoint)),
        capability_updates: nullable(o.capability_updates, "$.capability_updates", bool),
        budget_leases: nullable(o.budget_leases, "$.budget_leases", bool),
      }, ["cp", "endpoints", "capability_updates", "budget_leases"]);
    case "ack":
      return {
        t,
        session: sessionId(o.session, "$.session"),
        acks: arr(o.acks, "$.acks", (a, p) => {
          const x = obj(a, p);
          return { eid: eventId(x.eid, `${p}.eid`), seq: seq(x.seq, `${p}.seq`) };
        }),
      };
    case "reject":
      return { t, session: sessionId(o.session, "$.session"), ...rejectReason(o) };
    case "job":
      return { t, session: sessionId(o.session, "$.session"), seq: seq(o.seq, "$.seq"), eid: eventId(o.eid, "$.eid"), body: job(o.body, "$.body") };
    case "coord_reply": {
      const r = obj(o.reply, "$.reply");
      return {
        t,
        call: hubCallId(o.call, "$.call"),
        reply: { ok: bool(r.ok, "$.reply.ok"), code: nullable(r.code, "$.reply.code", str), text: str(r.text, "$.reply.text"), data: present(r.data, "$.reply.data") },
      };
    }
    case "moved":
      return { t, to: cpId(o.to, "$.to"), reason: oneOf<P.MovedReason>(["handoff", "force", "replica"])(o.reason, "$.reason"), ...(o.url === undefined ? {} : { url: str(o.url, "$.url") }) };
    case "budget_grant": {
      const l = obj(o.lease, "$.lease");
      return {
        t,
        root: sessionId(o.root, "$.root"),
        lease: { grant: leaseAmount(l.grant, "$.lease.grant"), total_granted: leaseAmount(l.total_granted, "$.lease.total_granted"), lease_id: str(l.lease_id, "$.lease.lease_id") },
      };
    }
    case "set_login":
      return { t, call: loginCallId(o.call, "$.call"), provider: loginProvider(o.provider, "$.provider"), action: loginAction(o.action, "$.action") };
    case "logins_off":
      return { t, providers: arr(o.providers, "$.providers", loginProvider) };
    default:
      return fail("$.t", `unknown frame ${JSON.stringify(t)}`);
  }
}

function nodeSummary(v: unknown, p: string): P.NodeSummary {
  const o = obj(v, p);
  return {
    node: nodeId(o.node, `${p}.node`),
    name: str(o.name, `${p}.name`),
    online: bool(o.online, `${p}.online`),
    last_seen: timestamp(o.last_seen, `${p}.last_seen`),
    capabilities: capabilities(o.capabilities, `${p}.capabilities`),
  };
}

function sessionSummary(v: unknown, p: string): P.SessionSummary {
  const o = obj(v, p);
  return pick({
    session: sessionId(o.session, `${p}.session`),
    title: str(o.title, `${p}.title`),
    state: sessionState(o.state, `${p}.state`),
    node: nodeId(o.node, `${p}.node`),
    harness: harnessId(o.harness, `${p}.harness`),
    model: str(o.model, `${p}.model`),
    created_at: timestamp(o.created_at, `${p}.created_at`),
    updated_at: timestamp(o.updated_at, `${p}.updated_at`),
    last_seq: seq(o.last_seq, `${p}.last_seq`),
    pending_approvals: uint(o.pending_approvals, `${p}.pending_approvals`),
    effort: nullable(o.effort, `${p}.effort`, effort),
    registry_version: registryVersion(o.registry_version, `${p}.registry_version`),
    spend_nanousd: uint(o.spend_nanousd, `${p}.spend_nanousd`),
    tree: nullable(o.tree, `${p}.tree`, (t, tp) => {
      const x = obj(t, tp);
      return {
        root: sessionId(x.root, `${tp}.root`),
        parent: nullable(x.parent, `${tp}.parent`, sessionId),
        name: agentName(x.name, `${tp}.name`),
        depth: uint(x.depth, `${tp}.depth`),
        origin: str(x.origin, `${tp}.origin`),
      };
    }),
    conversation: nullable(o.conversation, `${p}.conversation`, conversationInfo),
    source: nullable(o.source, `${p}.source`, modelSource),
  }, ["tree", "conversation"]);
}

function apiError(v: unknown): P.ApiError {
  const o = obj(v, "$");
  const error = str(o.error, "$.error");
  switch (error) {
    case "already_decided":
      return { error, decision: approvalDecision(o.decision, "$.decision") };
    case "unknown_request":
    case "session_ended":
    case "bad_option":
    case "bad_request":
    case "unauthorized":
    case "forbidden":
    case "not_found":
    case "rate_limited":
    case "unsupported_verdict":
    case "too_large":
    case "floor_unenforceable":
    case "not_conversation":
      return { error };
    case "busy":
      return { error, why: nullable(o.why, "$.why", busyWhy) };
    case "permission_denied":
      return { error, needs: permission(o.needs, "$.needs") };
    case "turn_limit":
      return { error, max_turns: u32(o.max_turns, "$.max_turns") };
    case "login_unavailable":
      return { error, provider: loginProvider(o.provider, "$.provider"), why: loginRefusal(o.why, "$.why") };
    case "node_offline":
    case "node_timeout":
      return { error };
    case "unknown_outcome":
    case "no_route":
    case "already_member":
    case "index_taken":
    case "identity_mismatch":
    case "not_sync":
    case "primary_reachable":
    case "lag_changed":
    case "name_taken":
    case "no_capable_node":
    case "expired":
    case "used":
    case "wrong_deployment":
    case "revoked":
    case "view_only":
      return { error };
    case "read_only":
      return { error, primary: nullable(o.primary, "$.primary", cpEndpoint) };
    case "draining":
      return { error, retry_after_ms: uint(o.retry_after_ms, "$.retry_after_ms") };
    case "wrong_set":
      return { error, set: nullable(o.set, "$.set", setId) };
    case "in_another_set":
      return { error, set: setId(o.set, "$.set") };
    case "bad_item":
    case "bad_limits":
    case "not_allowed":
      return { error, message: str(o.message, "$.message") };
    default:
      return fail("$.error", `unknown error ${JSON.stringify(error)}`);
  }
}

function pairClaimResponse(v: unknown): P.PairClaimResponse {
  const o = obj(v, "$");
  try {
    return { node: nodeId(o.node, "$.node"), token: str(o.token, "$.token") };
  } catch {
    return { device: deviceId(o.device, "$.device") };
  }
}

// ---------- M4: replication (§1.3 to §1.5), nodes, sources, links, repos ----------

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const REAL_TEXT = /^-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
export const REPL_CLASSES: readonly P.ReplClass[] = ["UserDO", "RegistryDO", "SessionDO", "SwarmDO", "TaskBoardDO", "TopicDO", "RepoDO"];
export const SHIP_MAX_ENTRIES = 256;
export const PULL_MAX_BYTES = 4 << 20;

function isBigInt(s: string): boolean {
  if (!/^-?(0|[1-9][0-9]*)$/.test(s)) return false;
  const n = BigInt(s);
  return n >= I64_MIN && n <= I64_MAX && (n > MAX_SAFE || n < -MAX_SAFE);
}

/** One SQLite value; mirrors `SqlJson::from_value`. */
export function sqlJson(v: unknown, p: string): P.SqlJson {
  if (v === null || typeof v === "string") return v;
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) fail(p, `${v} is not a safe integer; reals travel as $real and large integers as $int`);
    return v;
  }
  const o = obj(v, p);
  const keys = Object.keys(o);
  if (keys.length !== 1) fail(p, "not an SQL value");
  const k = keys[0] as string;
  const x = o[k];
  if (typeof x !== "string") fail(p, `${k} needs a string`);
  if (k === "$int" && isBigInt(x)) return { $int: x };
  if (k === "$real" && REAL_TEXT.test(x)) return { $real: x };
  if (k === "$hex" && /^([0-9a-f]{2})*$/.test(x)) return { $hex: x };
  return fail(p, `invalid ${k}: ${JSON.stringify(x)}`);
}

function sqlRow(v: unknown, p: string): Record<string, P.SqlJson> {
  const o = obj(v, p);
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, sqlJson(x, `${p}.${k}`)]));
}

const tableName = branded<string>("table name", ascii(/^[a-z_][a-z0-9_]{0,63}$/));

function rowChange(v: unknown, p: string): P.RowChange {
  const o = obj(v, p);
  const op = str(o.op, `${p}.op`);
  switch (op) {
    case "put":
      return { op, t: tableName(o.t, `${p}.t`), row: sqlRow(o.row, `${p}.row`) };
    case "del":
      return { op, t: tableName(o.t, `${p}.t`), key: sqlRow(o.key, `${p}.key`) };
    case "tbl":
      return { op, t: tableName(o.t, `${p}.t`), rows: arr(o.rows, `${p}.rows`, sqlRow) };
    default:
      return fail(`${p}.op`, `unknown op ${JSON.stringify(op)}`);
  }
}

/** Mirrors `ResendCmd`'s deserializer: a non-resendable command never stores arguments. */
function resendCmd(v: unknown, p: string): P.ResendCmd {
  const o = obj(v, p);
  const text = (k: string): string => {
    const x = o[k];
    if (typeof x !== "string" || x === "") fail(`${p}.${k}`, `ResendCmd needs a non-empty string ${k}`);
    return x;
  };
  const method = text("method");
  const key = text("key");
  if (o.resend === undefined) {
    if (o.args === undefined || o.args_sha256 !== undefined) fail(p, "a resendable command has args and no args_sha256");
    return { method, args: o.args as Json, key };
  }
  if (o.resend !== false) fail(`${p}.resend`, "resend is false or absent");
  if (o.args !== undefined) fail(`${p}.args`, "a non-resendable command stores no args");
  const args_sha256 = text("args_sha256");
  if (!/^[0-9a-f]{64}$/.test(args_sha256)) fail(`${p}.args_sha256`, "args_sha256 is 64 lowercase hex");
  return { method, key, args_sha256, resend: false };
}

function tip(v: unknown, p: string): P.Tip {
  const o = obj(v, p);
  return { seq: uint(o.seq, `${p}.seq`), epoch: epoch(o.epoch, `${p}.epoch`), sha: hex64(o.sha, `${p}.sha`) };
}

const roleName = oneOf<P.RoleName>(["primary", "draining", "replica", "deposed", "fresh"]);
const replClass = oneOf<P.ReplClass>(REPL_CLASSES);

function roleView(v: unknown, p: string): P.RoleView {
  const o = obj(v, p);
  return { role: roleName(o.role, `${p}.role`), epoch: epoch(o.epoch, `${p}.epoch`), primary: nullable(o.primary, `${p}.primary`, cpId), tip: tip(o.tip, `${p}.tip`) };
}

export function replEntry(v: unknown, p: string): P.ReplEntry {
  const o = obj(v, p);
  const s = uint(o.seq, `${p}.seq`);
  if (s < 1) fail(`${p}.seq`, "seq starts at 1");
  return {
    seq: s,
    epoch: epoch(o.epoch, `${p}.epoch`),
    ts: timestamp(o.ts, `${p}.ts`),
    kind: oneOf<P.EntryKind>(["changes", "epoch"])(o.kind, `${p}.kind`),
    cmds: arr(o.cmds, `${p}.cmds`, resendCmd),
    changes: arr(o.changes, `${p}.changes`, rowChange),
    sha: hex64(o.sha, `${p}.sha`),
  };
}

/** `{ ok: true, ...ok }` or `{ ok: false, ...fail }`. */
function okOrFail<A, B>(v: unknown, ok: (o: Obj) => A, failed: (o: Obj) => B): ({ ok: true } & A) | ({ ok: false } & B) {
  const o = obj(v, "$");
  if (o.ok === true) return { ok: true, ...ok(o) };
  if (o.ok === false) return { ok: false, ...failed(o) };
  return fail("$.ok", "ok must be true or false");
}

function shipFailure(o: Obj): P.ShipFailure {
  const reason = str(o.reason, "$.reason");
  switch (reason) {
    case "stale_epoch":
      return { reason, epoch: epoch(o.epoch, "$.epoch"), primary: cpId(o.primary, "$.primary") };
    case "mismatch":
      return { reason, tip: tip(o.tip, "$.tip") };
    case "need_snapshot":
      return { reason };
    case "schema_mismatch":
      return { reason, schema: uint(o.schema, "$.schema") };
    default:
      return fail("$.reason", `unknown reason ${JSON.stringify(reason)}`);
  }
}

function snapshotCursor(v: unknown, p: string): P.SnapshotCursor {
  const o = obj(v, p);
  return { table: tableName(o.table, `${p}.table`), after: arr(o.after, `${p}.after`, sqlJson) };
}

function cpProbe(v: unknown, p: string): P.CpProbe {
  const o = obj(v, p);
  return { cp: cpId(o.cp, `${p}.cp`), url: str(o.url, `${p}.url`) };
}

function cpLink(v: unknown, p: string): P.CpLink {
  const o = obj(v, p);
  return { from: cpId(o.from, `${p}.from`), to: cpId(o.to, `${p}.to`), url: str(o.url, `${p}.url`), checked_at: timestamp(o.checked_at, `${p}.checked_at`) };
}

function cpMember(v: unknown, p: string): P.CpMember {
  const o = obj(v, p);
  return { cp: cpId(o.cp, `${p}.cp`), index: cpIndex(o.index, `${p}.index`), url: str(o.url, `${p}.url`), sync: bool(o.sync, `${p}.sync`) };
}

function handoffWaiting(x: unknown, p: string): P.HandoffWaiting {
  const w = obj(x, p);
  return { name: objectName(w.name, `${p}.name`), last: nullable(w.last, `${p}.last`, str) };
}

function replicationStatus(v: unknown): P.ReplicationStatus {
  const o = obj(v, "$");
  const me = obj(o.self, "$.self");
  const f = obj(o.force, "$.force");
  return {
    self: {
      cp: cpId(me.cp, "$.self.cp"),
      index: cpIndex(me.index, "$.self.index"),
      url: str(me.url, "$.self.url"),
      role: oneOf<P.SelfRole>(["primary", "replica", "draining", "deposed", "mixed"])(me.role, "$.self.role"),
    },
    primary: nullable(o.primary, "$.primary", cpEndpoint),
    epoch: epoch(o.epoch, "$.epoch"),
    deployments: arr(o.deployments, "$.deployments", (x, p): P.DeploymentStatus => {
      const d = obj(x, p);
      return {
        cp: cpMember(d.cp, `${p}.cp`),
        role: oneOf<P.MemberRole>(["primary", "draining", "replica", "deposed", "fresh", "detached", "unknown"])(d.role, `${p}.role`),
        lag_entries: uint(d.lag_entries, `${p}.lag_entries`),
        lagging_objects: uint(d.lagging_objects, `${p}.lagging_objects`),
        last_contact_at: nullable(d.last_contact_at, `${p}.last_contact_at`, str),
        last_error: nullable(d.last_error, `${p}.last_error`, str),
      };
    }),
    links: arr(o.links, "$.links", cpLink),
    objects: uint(o.objects, "$.objects"),
    handoff: nullable(o.handoff, "$.handoff", (x, p): P.HandoffProgress => {
      const h = obj(x, p);
      return {
        to: cpId(h.to, `${p}.to`),
        phase: oneOf<P.HandoffPhase>(["fence", "drain", "assume"])(h.phase, `${p}.phase`),
        started_at: timestamp(h.started_at, `${p}.started_at`),
        remaining: uint(h.remaining, `${p}.remaining`),
        cancelling: h.cancelling === undefined ? false : bool(h.cancelling, `${p}.cancelling`),
        waiting: h.waiting === undefined ? [] : arr(h.waiting, `${p}.waiting`, handoffWaiting),
      };
    }),
    last_handoff:
      o.last_handoff === undefined
        ? null
        : nullable(o.last_handoff, "$.last_handoff", (x, p): P.HandoffRecord => {
            const h = obj(x, p);
            return {
              to: cpId(h.to, `${p}.to`),
              phases: arr(h.phases, `${p}.phases`, (y, q) => oneOf<P.HandoffPhase>(["fence", "drain", "assume"])(y, q)),
              outcome: oneOf<P.HandoffOutcome>(["assumed", "cancelled"])(h.outcome, `${p}.outcome`),
              started_at: timestamp(h.started_at, `${p}.started_at`),
              ended_at: timestamp(h.ended_at, `${p}.ended_at`),
              cancel:
                h.cancel === undefined
                  ? null
                  : nullable(h.cancel, `${p}.cancel`, (y, q): P.HandoffCancel => {
                      const c = obj(y, q);
                      return {
                        cause: oneOf<P.HandoffCancelCause>(["requested", "timeout"])(c.cause, `${q}.cause`),
                        phase: oneOf<P.HandoffPhase>(["fence", "drain", "assume"])(c.phase, `${q}.phase`),
                        stalled_ms: uint(c.stalled_ms, `${q}.stalled_ms`),
                        waiting: arr(c.waiting, `${q}.waiting`, handoffWaiting),
                      };
                    }),
            };
          }),
    force: { allowed: bool(f.allowed, "$.force.allowed"), silent_ms: uint(f.silent_ms, "$.force.silent_ms"), lag_entries: uint(f.lag_entries, "$.force.lag_entries"), not_resendable: uint(f.not_resendable, "$.force.not_resendable") },
    claims_paused: nullable(o.claims_paused, "$.claims_paused", cpId),
    reissue: o.reissue === undefined ? [] : arr(o.reissue, "$.reissue", (x, p) => {
      const r = obj(x, p);
      return { method: str(r.method, `${p}.method`), key: str(r.key, `${p}.key`) };
    }),
  };
}

function nodeView(v: unknown, p: string): P.NodeView {
  const o = obj(v, p);
  return {
    node: nodeId(o.node, `${p}.node`),
    name: str(o.name, `${p}.name`),
    online: bool(o.online, `${p}.online`),
    last_seen: timestamp(o.last_seen, `${p}.last_seen`),
    capabilities: capabilities(o.capabilities, `${p}.capabilities`),
    cp: nullable(o.cp, `${p}.cp`, cpId),
    live_sessions: uint(o.live_sessions, `${p}.live_sessions`),
    max_live_sessions: nullable(o.max_live_sessions, `${p}.max_live_sessions`, uint),
    agents: arr(o.agents, `${p}.agents`, (x, ap): P.NodeAgent => {
      const a = obj(x, ap);
      return { session: sessionId(a.session, `${ap}.session`), name: nullable(a.name, `${ap}.name`, agentName), root: nullable(a.root, `${ap}.root`, sessionId), state: sessionState(a.state, `${ap}.state`) };
    }),
    ...(o.home === undefined ? {} : { home: bool(o.home, `${p}.home`) }),
  };
}

function workItem(v: unknown, p: string): P.WorkItem {
  const o = obj(v, p);
  return {
    id: workItemId(o.id, `${p}.id`),
    source: sourceName(o.source, `${p}.source`),
    event: githubEvent(o.event, `${p}.event`),
    repo: str(o.repo, `${p}.repo`),
    number: uint(o.number, `${p}.number`),
    title: str(o.title, `${p}.title`),
    url: str(o.url, `${p}.url`),
    author: str(o.author, `${p}.author`),
    body: str(o.body, `${p}.body`),
    delivery: str(o.delivery, `${p}.delivery`),
    created_at: timestamp(o.created_at, `${p}.created_at`),
    state: oneOf<P.WorkItemState>(["open", "dismissed"])(o.state, `${p}.state`),
  };
}

const API = {
  pair_claim_request: (v: unknown): P.PairClaimRequest => {
    const o = obj(v, "$");
    return { code: str(o.code, "$.code"), kind: pairKind(o.kind, "$.kind"), name: str(o.name, "$.name") };
  },
  pair_claim_response: pairClaimResponse,
  pair_codes_request: (v: unknown): P.PairCodesRequest => ({ kind: pairKind(obj(v, "$").kind, "$.kind") }),
  pair_codes_response: (v: unknown): P.PairCodesResponse => {
    const o = obj(v, "$");
    return { code: str(o.code, "$.code"), expires_at: timestamp(o.expires_at, "$.expires_at") };
  },
  me_response: (v: unknown): P.MeResponse => {
    const o = obj(v, "$");
    const kind = pairKind(o.kind, "$.kind");
    if (kind === "node") fail("$.kind", "kind node is not a device");
    return { device: deviceId(o.device, "$.device"), name: str(o.name, "$.name"), scope: deviceScope(o.scope, "$.scope"), kind, permissions: permissionSet(o.permissions, "$.permissions") };
  },
  pair_state_response: (v: unknown): P.PairStateResponse => {
    const o = obj(v, "$");
    return { phone: phoneState(o.phone, "$.phone"), code_expires_at: nullable(o.code_expires_at, "$.code_expires_at", timestamp) };
  },
  node_list: (v: unknown): P.NodeSummary[] => arr(v, "$", nodeSummary),
  session_list: (v: unknown): P.SessionSummary[] => arr(v, "$", sessionSummary),
  create_session_request: (v: unknown): P.CreateSessionRequest => {
    const o = obj(v, "$");
    return pick({
      client_request_id: str(o.client_request_id, "$.client_request_id"),
      prompt: str(o.prompt, "$.prompt"),
      node: nullable(o.node, "$.node", nodeId),
      harness: harnessId(o.harness, "$.harness"),
      model: str(o.model, "$.model"),
      repo: repoRef(o.repo, "$.repo"),
      effort: nullable(o.effort, "$.effort", effort),
      limits: nullable(o.limits, "$.limits", treeLimits),
      approval_floor: nullable(o.approval_floor, "$.approval_floor", approvalFloor),
      nodes: nullable(o.nodes, "$.nodes", (x, p): P.NodeAllow => (x === "any" ? "any" : Array.isArray(x) ? arr(x, p, nodeId) : fail(p, 'nodes is "any" or a list of node ids'))),
      on_offline: nullable(o.on_offline, "$.on_offline", oneOf<P.OnOffline>(["wait", "move"])),
      move_after_ms: nullable(o.move_after_ms, "$.move_after_ms", (x, p) => {
        const n = uint(x, p);
        if (n < 10_000 || n > 3_600_000) fail(p, `move_after_ms ${n} is not 10000 to 3600000`);
        return n;
      }),
      conversation: nullable(o.conversation, "$.conversation", bool),
      source: nullable(o.source, "$.source", modelSource),
      api_helpers: nullable(o.api_helpers, "$.api_helpers", apiHelpers),
    }, ["limits", "approval_floor", "api_helpers"]);
  },
  create_session_response: (v: unknown): P.CreateSessionResponse => ({ session: sessionId(obj(v, "$").session, "$.session") }),
  events_page: (v: unknown): P.EventsPage => {
    const o = obj(v, "$");
    return { events: arr(o.events, "$.events", event), last_seq: seq(o.last_seq, "$.last_seq") };
  },
  seq_response: (v: unknown): P.SeqResponse => ({ seq: seq(obj(v, "$").seq, "$.seq") }),
  stream_frame: (v: unknown): P.StreamFrame => {
    const o = obj(v, "$");
    const t = str(o.t, "$.t");
    if (t !== "events") fail("$.t", `unknown frame ${JSON.stringify(t)}`);
    return { t, events: arr(o.events, "$.events", event) };
  },
  decide_request: (v: unknown): P.DecideRequest => {
    const o = obj(v, "$");
    return { request_id: requestId(o.request_id, "$.request_id"), option_id: str(o.option_id, "$.option_id") };
  },
  cancel_session_request: (v: unknown): P.CancelSessionRequest => ({
    client_request_id: str(obj(v, "$").client_request_id, "$.client_request_id"),
  }),
  api_error: apiError,
  registry_item: (v: unknown): P.RegistryItem => registryItem(v, "$"),
  registry_snapshot: (v: unknown): P.RegistrySnapshot => registrySnapshot(v, "$"),
  registry_write_response: (v: unknown): P.RegistryWriteResponse => ({ version: registryVersion(obj(v, "$").version, "$.version") }),
  node_view_list: (v: unknown): P.NodeView[] => arr(v, "$", nodeView),
  me_links_request: (v: unknown): P.MeLinksRequest => ({ cp: cpId(obj(v, "$").cp, "$.cp") }),
  me_links_response: (v: unknown): P.MeLinksResponse => {
    const o = obj(v, "$");
    return { link: str(o.link, "$.link"), expires_at: timestamp(o.expires_at, "$.expires_at") };
  },
  login_request: (v: unknown): P.LoginRequest => ({ ticket: str(obj(v, "$").ticket, "$.ticket") }),
  repo_put_request: (v: unknown): P.RepoPutRequest => {
    const o = obj(v, "$");
    const out: P.RepoPutRequest = pick({ trunk: nullable(o.trunk, "$.trunk", str) }, ["trunk"]);
    if (o.mirror !== undefined) out.mirror = nullable(o.mirror, "$.mirror", (x, p) => ({ url: str(obj(x, p).url, `${p}.url`) }));
    return out;
  },
  repo_put_response: (v: unknown): P.RepoPutResponse => {
    const o = obj(v, "$");
    return {
      repo: repoName(o.repo, "$.repo"),
      trunk: str(o.trunk, "$.trunk"),
      refs: arr(o.refs, "$.refs", (x, p) => {
        const r = obj(x, p);
        return { name: gitRef(r.name, `${p}.name`), tip: sha1(r.tip, `${p}.tip`) };
      }),
    };
  },
  work_item: (v: unknown): P.WorkItem => workItem(v, "$"),
  webhook_outcome: (v: unknown): P.WebhookOutcome => {
    const o = obj(v, "$");
    if (o.accepted === true) {
      if (o.work_item === undefined) fail("$.work_item", "missing work_item");
      return { accepted: true, work_item: workItemId(o.work_item, "$.work_item") };
    }
    if (o.accepted === false) {
      if (o.ignored === undefined) fail("$.ignored", "missing ignored");
      return { accepted: false, ignored: oneOf<P.WebhookIgnored>(["event", "action", "repo", "trigger", "author", "duplicate"])(o.ignored, "$.ignored") };
    }
    return fail("$.accepted", "accepted must be true or false");
  },
  repl_entry: (v: unknown): P.ReplEntry => replEntry(v, "$"),
  epoch_entry_body: (v: unknown): P.EpochEntryBody => {
    const o = obj(v, "$");
    return {
      epoch: epoch(o.epoch, "$.epoch"),
      primary: cpId(o.primary, "$.primary"),
      mode: epochMode(o.mode, "$.mode"),
      previous: nullable(o.previous, "$.previous", epoch),
      forced_from: nullable(o.forced_from, "$.forced_from", (x, p) => {
        const f = obj(x, p);
        return { cp: cpId(f.cp, `${p}.cp`), seq: uint(f.seq, `${p}.seq`), sha: hex64(f.sha, `${p}.sha`) };
      }),
    };
  },
  ship_batch: (v: unknown): P.ShipBatch => {
    const o = obj(v, "$");
    const out = { set: setId(o.set, "$.set"), from: cpId(o.from, "$.from"), schema: uint(o.schema, "$.schema"), epoch: epoch(o.epoch, "$.epoch"), prev: tip(o.prev, "$.prev"), entries: arr(o.entries, "$.entries", replEntry) };
    if (out.entries.length > SHIP_MAX_ENTRIES) fail("$.entries", `${out.entries.length} entries in one ship; at most ${SHIP_MAX_ENTRIES}`);
    return out;
  },
  ship_reply: (v: unknown): P.ShipReply => okOrFail(v, (o) => ({ tip: tip(o.tip, "$.tip") }), shipFailure),
  pull_request: (v: unknown): P.PullRequest => {
    const o = obj(v, "$");
    const out = { set: setId(o.set, "$.set"), from: cpId(o.from, "$.from"), schema: uint(o.schema, "$.schema"), seen: epoch(o.seen, "$.seen"), after: tip(o.after, "$.after"), max_bytes: uint(o.max_bytes, "$.max_bytes") };
    if (out.max_bytes < 1 || out.max_bytes > PULL_MAX_BYTES) fail("$.max_bytes", `max_bytes ${out.max_bytes} is not 1 to ${PULL_MAX_BYTES}`);
    return out;
  },
  pull_reply: (v: unknown): P.PullReply =>
    okOrFail(
      v,
      (o) => ({ role: roleView(o.role, "$.role"), entries: arr(o.entries, "$.entries", replEntry), tip: tip(o.tip, "$.tip"), handoff_to: nullable(o.handoff_to, "$.handoff_to", cpId) }),
      (o) => ({ reason: oneOf<P.PullFailReason>(["mismatch", "need_snapshot", "schema_mismatch"])(o.reason, "$.reason"), tip: nullable(o.tip, "$.tip", tip), schema: nullable(o.schema, "$.schema", uint) }),
    ),
  snapshot_request: (v: unknown): P.SnapshotRequest => {
    const o = obj(v, "$");
    return { set: setId(o.set, "$.set"), from: cpId(o.from, "$.from"), schema: uint(o.schema, "$.schema"), cursor: nullable(o.cursor, "$.cursor", snapshotCursor) };
  },
  snapshot_page: (v: unknown): P.SnapshotPage => {
    const o = obj(v, "$");
    return { as_of: tip(o.as_of, "$.as_of"), schema: uint(o.schema, "$.schema"), table: tableName(o.table, "$.table"), rows: arr(o.rows, "$.rows", sqlRow), next: nullable(o.next, "$.next", snapshotCursor) };
  },
  digest_reply: (v: unknown): P.DigestReply => {
    const o = obj(v, "$");
    return {
      tip: tip(o.tip, "$.tip"),
      tables: arr(o.tables, "$.tables", (x, p) => {
        const t = obj(x, p);
        return { table: tableName(t.table, `${p}.table`), rows: uint(t.rows, `${p}.rows`), sha: hex64(t.sha, `${p}.sha`) };
      }),
    };
  },
  hello_request: (v: unknown): P.HelloRequest => ({ probe: arr(obj(v, "$").probe, "$.probe", cpProbe) }),
  hello_reply: (v: unknown): P.HelloReply => {
    const o = obj(v, "$");
    const schema: Partial<Record<P.ReplClass, number>> = {};
    for (const [k, x] of Object.entries(obj(o.schema, "$.schema"))) schema[replClass(k, `$.schema.${k}`)] = uint(x, `$.schema.${k}`);
    return {
      cp: cpId(o.cp, "$.cp"),
      index: cpIndex(o.index, "$.index"),
      url: str(o.url, "$.url"),
      schema,
      bundle_sha256: hex64(o.bundle_sha256, "$.bundle_sha256"),
      reached: arr(o.reached, "$.reached", cpProbe),
      set: nullable(o.set, "$.set", setId),
    };
  },
  assume_request: (v: unknown): P.AssumeRequest => {
    const o = obj(v, "$");
    return { set: setId(o.set, "$.set"), from: cpId(o.from, "$.from"), tip: tip(o.tip, "$.tip"), mode: oneOf<P.AssumeMode>(["handoff"])(o.mode, "$.mode") };
  },
  release_request: (v: unknown): P.ReleaseRequest => {
    const o = obj(v, "$");
    return { set: setId(o.set, "$.set"), from: cpId(o.from, "$.from"), tip: tip(o.tip, "$.tip") };
  },
  handoff_reply: (v: unknown): P.HandoffReply =>
    okOrFail(
      v,
      (o) => ({ epoch: epoch(o.epoch, "$.epoch") }),
      (o) => ({ reason: oneOf<P.HandoffFailReason>(["tip_moved", "not_draining", "stale_epoch"])(o.reason, "$.reason"), tip: tip(o.tip, "$.tip") }),
    ),
  resend_request: (v: unknown): P.ResendRequest => {
    const o = obj(v, "$");
    const e = obj(o.entry, "$.entry");
    return { set: setId(o.set, "$.set"), from: cpId(o.from, "$.from"), entry: { seq: uint(e.seq, "$.entry.seq"), epoch: epoch(e.epoch, "$.entry.epoch") }, cmd: resendCmd(o.cmd, "$.cmd") };
  },
  resend_reply: (v: unknown): P.ResendReply =>
    okOrFail(
      v,
      (o) => ({ outcome: oneOf<P.ResendOutcome>(["applied", "already_present"])(o.outcome, "$.outcome") }),
      (o) => ({ reason: oneOf<P.ResendFailReason>(["not_primary", "not_resendable", "rejected"])(o.reason, "$.reason"), detail: str(o.detail, "$.detail") }),
    ),
  cp_link: (v: unknown): P.CpLink => cpLink(v, "$"),
  replication_status: replicationStatus,
  object_repl_states: (v: unknown): P.ObjectReplState[] =>
    arr(v, "$", (x, p) => {
      const o = obj(x, p);
      return {
        name: objectName(o.name, `${p}.name`),
        class: replClass(o.class, `${p}.class`),
        role: roleName(o.role, `${p}.role`),
        epoch: epoch(o.epoch, `${p}.epoch`),
        tip: tip(o.tip, `${p}.tip`),
        peers: arr(o.peers, `${p}.peers`, (y, pp) => {
          const q = obj(y, pp);
          return { cp: cpId(q.cp, `${pp}.cp`), acked: nullable(q.acked, `${pp}.acked`, tip), last_ok_at: nullable(q.last_ok_at, `${pp}.last_ok_at`, str), last_error: nullable(q.last_error, `${pp}.last_error`, str) };
        }),
      };
    }),
  replicate_request: (v: unknown): P.ReplicateRequest => {
    const o = obj(v, "$");
    return { url: str(o.url, "$.url"), sync: nullable(o.sync, "$.sync", bool), client_request_id: str(o.client_request_id, "$.client_request_id") };
  },
  replicate_response: (v: unknown): P.ReplicateResponse => {
    const o = obj(v, "$");
    return { deployment: cpMember(o.deployment, "$.deployment"), links: arr(o.links, "$.links", cpLink), objects: uint(o.objects, "$.objects") };
  },
  handoff_request: (v: unknown): P.HandoffRequest => {
    const o = obj(v, "$");
    return { to: cpId(o.to, "$.to"), client_request_id: str(o.client_request_id, "$.client_request_id") };
  },
  force_request: (v: unknown): P.ForceRequest => {
    const o = obj(v, "$");
    return { client_request_id: str(o.client_request_id, "$.client_request_id"), acknowledge_lag: uint(o.acknowledge_lag, "$.acknowledge_lag") };
  },
  sync_request: (v: unknown): P.SyncRequest => ({ cp: cpId(obj(v, "$").cp, "$.cp") }),
  user_settings: (v: unknown): P.UserSettings => ({ approvals_from_phone_only: bool(obj(v, "$").approvals_from_phone_only, "$.approvals_from_phone_only") }),
  send_message_request: (v: unknown): P.SendMessageRequest => {
    const o = obj(v, "$");
    const client_request_id = str(o.client_request_id, "$.client_request_id");
    const text = str(o.text, "$.text");
    const trimmed = text.trim();
    if (!trimmed) fail("$.text", "text is empty");
    const n = utf8Bytes(trimmed);
    if (n > MAX_MESSAGE_BYTES) throw new ParseError("too_large", `text is ${n} bytes`);
    return { client_request_id, text };
  },
  credential_view: credentialView,
  claim_code_request: (v: unknown): P.ClaimCodeRequest => {
    const code = str(obj(v, "$").code, "$.code");
    if (!PAIRING_CODE.test(code)) fail("$.code", "a code is 4 digits, a dash and 12 digits");
    return { code };
  },
  claim_code_reply: (v: unknown): P.ClaimCodeReply => {
    const o = obj(v, "$");
    const t = str(o.t, "$.t");
    if (t === "claimed") return { t, device: deviceId(o.device, "$.device") };
    if (t === "rejected") return { t, reason: str(o.reason, "$.reason") };
    return fail("$.t", `unknown claim reply ${JSON.stringify(t)}`);
  },
  model_source: (v: unknown): P.ModelSource => modelSource(v, "$"),
  set_login_request: (v: unknown): P.SetLoginRequest => {
    const o = obj(v, "$");
    return { provider: loginProvider(o.provider, "$.provider"), action: loginAction(o.action, "$.action") };
  },
  login_view: (v: unknown): P.LoginView => {
    const o = obj(v, "$");
    return pick({
      provider: loginProvider(o.provider, "$.provider"),
      state: loginState(o.state, "$.state"),
      sign_in: signIn(o.sign_in, "$.sign_in"),
      used_by: arr(o.used_by, "$.used_by", harnessId),
      unsandboxed_live: u32(o.unsandboxed_live, "$.unsandboxed_live"),
      detail: nullable(o.detail, "$.detail", loginDetail),
      sign_out_offered: o.sign_out_offered === undefined ? false : bool(o.sign_out_offered, "$.sign_out_offered"),
    }, ["detail"]);
  },
  chatgpt_sign_in_request: (v: unknown): P.ChatgptSignInRequest => ({ consent_background_use: bool(obj(v, "$").consent_background_use, "$.consent_background_use") }),
  chatgpt_sign_out_request: (v: unknown): P.ChatgptSignOutRequest => {
    const o = obj(v, "$");
    return { forget_registration: bool(o.forget_registration, "$.forget_registration"), without_revoking: bool(o.without_revoking, "$.without_revoking") };
  },
};

export type ApiBody = keyof typeof API;
export const API_BODIES = Object.keys(API) as ApiBody[];

function run<T>(f: () => T): Parsed<T> {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof ParseError) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}

export function parseEvent(text: string): Parsed<P.Event> {
  return run(() => event(parseText(text, false), "$"));
}

export function parseNodeToCp(text: string): Parsed<P.NodeToCp> {
  return run(() => nodeToCp(parseText(text, true)));
}

export function parseCpToNode(text: string): Parsed<P.CpToNode> {
  return run(() => cpToNode(parseText(text, true)));
}

export function parseApi<K extends ApiBody>(name: K, text: string): Parsed<ReturnType<(typeof API)[K]>> {
  return run(() => API[name](parseText(text, false)) as ReturnType<(typeof API)[K]>);
}

export const EVENT_TYPES = [...BODIES.keys(), "unknown"];
const NODE_TO_CP = ["hello", "capabilities", "events", "job_ack", "coord", "budget_lease", "set_login_result"];
const CP_TO_NODE = ["welcome", "ack", "reject", "job.start_session", "job.approval_decision", "job.cancel", "job.prompt", "job.close", "job.mirror_push", "coord_reply", "moved", "budget_grant", "set_login", "logins_off"];

/** Every variant the fixture corpus must cover; equal to the Rust `list-variants` output. */
export const VARIANTS = [
  ...EVENT_TYPES.map((t) => `event.${t}`),
  ...NODE_TO_CP.map((t) => `node_to_cp.${t}`),
  ...CP_TO_NODE.map((t) => `cp_to_node.${t}`),
  ...API_BODIES.map((t) => `api.${t}`),
];

/** Parses `text` with the parser for `variant`'s family and names the variant it turned out to be. */
export function parseAs(variant: string, text: string): Parsed<{ variant: string; value: unknown }> {
  const family = variant.split(".")[0];
  const tagged = <T>(r: Parsed<T>, name: (v: T) => string): Parsed<{ variant: string; value: unknown }> =>
    r.ok ? { ok: true, value: { variant: name(r.value), value: r.value } } : r;
  switch (family) {
    case "event":
      return tagged(parseEvent(text), (e) => `event.${e.type}`);
    case "node_to_cp":
      return tagged(parseNodeToCp(text), (f) => `node_to_cp.${f.t}`);
    case "cp_to_node":
      return tagged(parseCpToNode(text), (f) => `cp_to_node.${f.t === "job" ? `job.${f.body.kind}` : f.t}`);
    case "api":
      return tagged(parseApi(variant.slice(4) as ApiBody, text), () => variant);
    default:
      throw new Error(`unknown variant family ${variant}`);
  }
}
