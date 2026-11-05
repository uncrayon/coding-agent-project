// Parsers for untrusted text. The Rust crate (`packages/protocol/rust/src/parse.rs`) is the
// oracle: `scripts/protocol-check.sh` runs both over the fixture corpus and requires the same
// verdict, error code and value. Shared rules:
// - A JSON number is an integer only when it is a safe integer, as `JSON.parse` sees it.
// - Unknown keys are dropped. A missing nullable or JSON-typed field reads as null.
// - Node link frames over 1 MiB are `too_large`. In a node `events` frame, more than 256
//   events, or one event over 256 KiB of compact JSON, is `too_large`, checked before shape.
// - A node event outside the node allow-list is `forbidden`.

import type * as P from "./generated/index.ts";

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
const gitSha = branded<string>("git sha", (s) => GIT_SHA.test(s));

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

function repoRef(v: unknown, path: string): P.RepoRef {
  const o = obj(v, path);
  const provider = str(o.provider, `${path}.provider`);
  if (provider !== "node_local") fail(`${path}.provider`, `unknown provider ${JSON.stringify(provider)}`);
  return { provider, node: nodeId(o.node, `${path}.node`), name: str(o.name, `${path}.name`) };
}

export const EFFORTS: readonly P.Effort[] = ["low", "medium", "high", "max"];
const effort = oneOf<P.Effort>(EFFORTS);
const verdict = oneOf<P.Verdict>(["allow", "deny", "ask"]);

function capabilities(v: unknown, path: string): P.NodeCapabilities {
  const o = obj(v, path);
  const g = obj(o.gateway, `${path}.gateway`);
  return {
    os: str(o.os, `${path}.os`),
    harnesses: arr(o.harnesses, `${path}.harnesses`, (h, p): P.HarnessInfo => {
      const x = obj(h, p);
      return {
        id: harnessId(x.id, `${p}.id`),
        version: str(x.version, `${p}.version`),
        adapter_version: str(x.adapter_version, `${p}.adapter_version`),
        models: arr(x.models, `${p}.models`, str),
        efforts: arr(x.efforts, `${p}.efforts`, effort),
        state: oneOf<P.HarnessState>(["ready", "not_installed", "broken"])(x.state, `${p}.state`),
        detail: nullable(x.detail, `${p}.detail`, str),
        approval_model: oneOf<P.ApprovalModel>(["per_tool", "escalation_only", "none"])(x.approval_model, `${p}.approval_model`),
        auth: oneOf<P.AuthMode>(["gateway_api_key", "harness_login"])(x.auth, `${p}.auth`),
      };
    }),
    gateway: {
      models: arr(g.models, `${path}.gateway.models`, (m, p): P.GatewayModel => {
        const x = obj(m, p);
        return {
          id: str(x.id, `${p}.id`),
          provider: providerId(x.provider, `${p}.provider`),
          available: bool(x.available, `${p}.available`),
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
  };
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
    const rules = arr(o.rules, `${p}.rules`, (r, rp): P.ToolRule => {
      const x = obj(r, rp);
      const server = str(x.server, `${rp}.server`);
      if (server !== "*") mcpServerName(server, `${rp}.server`);
      return { id: ruleId(x.id, `${rp}.id`), server, tool: nonEmpty(x.tool, `${rp}.tool`), harnesses: harnessList(x.harnesses, `${rp}.harnesses`), verdict: verdict(x.verdict, `${rp}.verdict`) };
    });
    const item: P.RegistryItem = { kind: "tool_policy", name: "default", rules, default_verdict: oneOf<P.DefaultVerdict>(["allow", "deny"])(o.default_verdict, `${p}.default_verdict`) };
    unique(rules.map((r) => r.id), p, "rule id");
    return item;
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
const statusState = oneOf<P.StatusState>(["queued", "starting", "running", "done", "failed", "cancelled"]);
const sessionState = oneOf<P.SessionState>(["queued", "starting", "running", "awaiting_approval", "done", "failed", "cancelled"]);
const pairKind = oneOf<P.PairKind>(["device", "node"]);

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

/** The one table from wire `type` to payload parser. Mirrors `EventBody::from_parts`. */
const BODIES = new Map<string, (v: unknown, path: string) => unknown>([
  ["epoch", (v, p): P.EpochMarker => {
    const o = obj(v, p);
    return { epoch: epoch(o.epoch, `${p}.epoch`), primary: str(o.primary, `${p}.primary`) };
  }],
  ["prompt", (v, p): P.PromptPayload => ({ text: str(obj(v, p).text, `${p}.text`) })],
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
    return pick({ ...toolFields(o, p), status: nullable(o.status, `${p}.status`, toolStatus) }, TOOL_OPTIONAL);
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
    return {
      op: oneOf<P.CheckpointOp>(["checkpoint"])(o.op, `${p}.op`),
      node: nodeId(o.node, `${p}.node`),
      repo: repoRef(o.repo, `${p}.repo`),
      branch: str(o.branch, `${p}.branch`),
      commit: gitSha(o.commit, `${p}.commit`),
      parent: gitSha(o.parent, `${p}.parent`),
      files_changed: uint(o.files_changed, `${p}.files_changed`),
      agent_commits: uint(o.agent_commits, `${p}.agent_commits`),
      trailers: {
        agent_session: sessionId(t.agent_session, `${p}.trailers.agent_session`),
        causation_id: eventId(t.causation_id, `${p}.trailers.causation_id`),
        harness: harnessId(t.harness, `${p}.trailers.harness`),
        model: str(t.model, `${p}.trailers.model`),
      },
    };
  }],
  ["status", (v, p): P.StatusChange => {
    const o = obj(v, p);
    return pick(
      {
        state: statusState(o.state, `${p}.state`),
        stop_reason: nullable(o.stop_reason, `${p}.stop_reason`, str),
        detail: nullable(o.detail, `${p}.detail`, str),
      },
      ["stop_reason", "detail"],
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
    return {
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
      outcome: oneOf<P.ModelCallOutcome>(["ok", "upstream_error", "client_aborted", "gateway_error", "rejected_revoked", "rejected_limit"])(o.outcome, `${p}.outcome`),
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
    };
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
      outcome: oneOf<P.McpCallOutcome>(["ok", "tool_error", "denied", "declined", "server_error", "unknown_tool", "timeout", "cancelled", "result_too_large"])(o.outcome, `${p}.outcome`),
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
    default:
      return fail("$.t", `unknown frame ${JSON.stringify(t)}`);
  }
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
      return {
        kind,
        prompt: str(o.prompt, `${path}.prompt`),
        harness: harnessId(o.harness, `${path}.harness`),
        model: str(o.model, `${path}.model`),
        effort: nullable(o.effort, `${path}.effort`, effort),
        repo: repoRef(o.repo, `${path}.repo`),
        registry: registrySnapshot(o.registry, `${path}.registry`),
      };
    case "approval_decision":
      return { kind, decision: approvalDecision(o.decision, `${path}.decision`) };
    case "cancel":
      return { kind };
    default:
      return fail(`${path}.kind`, `unknown job ${JSON.stringify(kind)}`);
  }
}

function cpToNode(v: unknown): P.CpToNode {
  const o = obj(v, "$");
  const t = str(o.t, "$.t");
  switch (t) {
    case "welcome":
      return { t, protocol: uint(o.protocol, "$.protocol"), node: nodeId(o.node, "$.node"), server_time: timestamp(o.server_time, "$.server_time") };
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
  return {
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
  };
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
      return { error };
    case "bad_item":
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
    return { device: deviceId(o.device, "$.device"), name: str(o.name, "$.name") };
  },
  node_list: (v: unknown): P.NodeSummary[] => arr(v, "$", nodeSummary),
  session_list: (v: unknown): P.SessionSummary[] => arr(v, "$", sessionSummary),
  create_session_request: (v: unknown): P.CreateSessionRequest => {
    const o = obj(v, "$");
    return {
      client_request_id: str(o.client_request_id, "$.client_request_id"),
      prompt: str(o.prompt, "$.prompt"),
      node: nodeId(o.node, "$.node"),
      harness: harnessId(o.harness, "$.harness"),
      model: str(o.model, "$.model"),
      repo: repoRef(o.repo, "$.repo"),
      effort: nullable(o.effort, "$.effort", effort),
    };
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
const NODE_TO_CP = ["hello", "events", "job_ack"];
const CP_TO_NODE = ["welcome", "ack", "reject", "job.start_session", "job.approval_decision", "job.cancel"];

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
