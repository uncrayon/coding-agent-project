// The hub's native tools (M3 §1.7). The control plane owns each tool's schema and its argument
// parser, built together from one definition so they cannot drift; the node only lists the tools,
// applies the tool policy and forwards each call. Schemas are draft-07 with no $ref and no unions.
import type { NativeTool } from "@alethio/protocol";

export class ArgError extends Error {}

export interface S<T> {
  schema: Record<string, unknown>;
  parse: (v: unknown, path: string) => T;
}

const fail = (path: string, what: string): never => {
  throw new ArgError(`${path}: ${what}`);
};

const utf8 = (s: string) => new TextEncoder().encode(s).length;

function str(o: { min?: number; max?: number; pattern?: RegExp; desc?: string } = {}): S<string> {
  const schema: Record<string, unknown> = { type: "string" };
  if (o.min !== undefined) schema.minLength = o.min;
  if (o.max !== undefined) schema.maxLength = o.max;
  if (o.pattern) schema.pattern = o.pattern.source;
  if (o.desc) schema.description = o.desc;
  return {
    schema,
    parse: (v, p) => {
      if (typeof v !== "string") fail(p, "expected a string");
      const s = v as string;
      if (o.min !== undefined && s.length < o.min) fail(p, `at least ${o.min} characters`);
      if (o.max !== undefined && utf8(s) > o.max) fail(p, `at most ${o.max} bytes`);
      if (o.pattern && !o.pattern.test(s)) fail(p, `must match ${o.pattern.source}`);
      return s;
    },
  };
}

function int(o: { min?: number; max?: number; desc?: string } = {}): S<number> {
  const schema: Record<string, unknown> = { type: "integer" };
  if (o.min !== undefined) schema.minimum = o.min;
  if (o.max !== undefined) schema.maximum = o.max;
  if (o.desc) schema.description = o.desc;
  return {
    schema,
    parse: (v, p) => {
      if (typeof v !== "number" || !Number.isSafeInteger(v)) fail(p, "expected an integer");
      if (o.min !== undefined && (v as number) < o.min) fail(p, `at least ${o.min}`);
      if (o.max !== undefined && (v as number) > o.max) fail(p, `at most ${o.max}`);
      return v as number;
    },
  };
}

function enm<T extends string>(values: readonly T[], desc?: string): S<T> {
  return {
    schema: { type: "string", enum: values, ...(desc ? { description: desc } : {}) },
    parse: (v, p) => (values.includes(v as T) ? (v as T) : fail(p, `one of ${values.join(", ")}`)),
  };
}

function list<T>(item: S<T>, o: { min?: number; max?: number; desc?: string } = {}): S<T[]> {
  const schema: Record<string, unknown> = { type: "array", items: item.schema };
  if (o.min !== undefined) schema.minItems = o.min;
  if (o.max !== undefined) schema.maxItems = o.max;
  if (o.desc) schema.description = o.desc;
  return {
    schema,
    parse: (v, p) => {
      if (!Array.isArray(v)) fail(p, "expected an array");
      const a = v as unknown[];
      if (o.min !== undefined && a.length < o.min) fail(p, `at least ${o.min} items`);
      if (o.max !== undefined && a.length > o.max) fail(p, `at most ${o.max} items`);
      return a.map((x, i) => item.parse(x, `${p}[${i}]`));
    },
  };
}

type Field = { s: S<unknown>; required: boolean };
const req = <T>(s: S<T>) => ({ s, required: true as const });
const opt = <T>(s: S<T>) => ({ s, required: false as const });
type Shape = Record<string, { s: S<unknown>; required: boolean }>;
type Out<F extends Shape> = { [K in keyof F]: F[K] extends { s: S<infer T>; required: true } ? T : F[K] extends { s: S<infer T> } ? T | null : never };

function obj<F extends Shape>(fields: F, desc?: string): S<Out<F>> {
  const properties = Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.s.schema]));
  const required = Object.entries(fields).filter(([, f]) => f.required).map(([k]) => k);
  return {
    schema: { type: "object", properties, required, additionalProperties: false, ...(desc ? { description: desc } : {}) },
    parse: (v, p) => {
      if (typeof v !== "object" || v === null || Array.isArray(v)) fail(p, "expected an object");
      const o = v as Record<string, unknown>;
      for (const k of Object.keys(o)) if (!(k in fields)) fail(`${p}.${k}`, "unknown field");
      const out: Record<string, unknown> = {};
      for (const [k, f] of Object.entries(fields) as [string, Field][]) {
        const x = o[k];
        if (x === undefined || x === null) {
          if (f.required) fail(`${p}.${k}`, "required");
          out[k] = null;
        } else out[k] = f.s.parse(x, `${p}.${k}`);
      }
      return out as Out<F>;
    },
  };
}

export const AGENT_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const NAME32 = /^[a-z][a-z0-9-]{0,31}$/;
const TASK_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const CRITERION_ID = /^[a-z0-9][a-z0-9-]{0,15}$/;
const REL_PATH = /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[^\\\u0000]{1,512}$/;
export const ADDRESS = /^(agent:[a-z][a-z0-9-]{0,23}|parent|children|topic:[a-z][a-z0-9-]{0,31}|a2a:[a-z][a-z0-9-]{0,31})$/;

const agentName = str({ pattern: AGENT_NAME });
const relPath = str({ pattern: REL_PATH, desc: "a path relative to the worktree" });
const waitMs = int({ min: 0, max: 25_000, desc: "how long to wait, at most 25000 ms; call again if it times out" });

const check = obj(
  {
    kind: req(enm(["result_contains", "file_exists", "file_contains"] as const)),
    path: opt(relPath),
    text: opt(str({ min: 1, max: 1024 })),
  },
  "how the criterion is verified; omit it for a criterion nobody checks",
);

const brief = obj({
  goal: req(str({ min: 1, max: 4096 })),
  acceptance: req(list(obj({ id: req(str({ pattern: CRITERION_ID })), text: req(str({ min: 1, max: 1024 })), check: opt(check) }), { min: 1, max: 16 })),
  constraints: opt(list(str({ max: 512 }), { max: 16 })),
  contracts: opt(list(str({ min: 1, max: 64 }), { max: 16, desc: "board contract names the child must respect" })),
  references: opt(list(relPath, { max: 32 })),
  report: req(str({ min: 1, max: 1024, desc: "the format of the final answer" })),
  roster: opt(list(agentName, { max: 16, desc: "agents it may message besides its parent and its own children" })),
});

const budget = obj({ tokens: opt(int({ min: 1 })), nanousd: opt(int({ min: 1, desc: "nano-USD; 1000000 is $0.001" })), wall_ms: opt(int({ min: 10_000 })) });

const sendKind = enm(["request", "inform"] as const);
const text = str({ min: 1, max: 8192 });

export const SPAWN = obj({
  name: req(agentName),
  profile: opt(str({ pattern: NAME32 })),
  harness: opt(str({ pattern: /^[a-z][a-z0-9-]{0,63}$/ })),
  model: opt(str({ min: 1, max: 128 })),
  effort: opt(enm(["low", "medium", "high", "max"] as const)),
  funding: opt(enm(["inherit", "api", "openai_subscription"] as const, "inherit your immediate parent source, or explicitly choose an authorized source; API helpers require budget.nanousd")),
  workspace: req(enm(["fork", "share"] as const, "fork: its own copy of your files; share: your worktree")),
  brief: req(brief),
  budget: opt(budget),
  node: opt(str({ min: 1, max: 64, desc: "where it runs: same (your machine, the default), any (any capable machine this tree may use), or a machine's name" })),
});

export type SpawnArgs = ReturnType<typeof SPAWN.parse>;
export type Criterion = SpawnArgs["brief"]["acceptance"][number];
export type BriefArgs = SpawnArgs["brief"];

const ARGS = {
  agents__catalog: obj({}),
  agents__spawn: SPAWN,
  agents__wait: obj({ agents: req(list(agentName, { min: 1, max: 32 })), timeout_ms: opt(waitMs) }),
  agents__status: obj({ agents: opt(list(agentName, { max: 32 })) }),
  agents__cancel: obj({ agent: req(agentName) }),
  agents__send: obj({
    to: req(str({ pattern: ADDRESS, desc: "agent:<name>, parent, children or topic:<name>" })),
    kind: req(sendKind),
    text: req(text),
    data: opt({ schema: { type: "object" }, parse: (v, p) => (typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : fail(p, "expected an object")) }),
    files: opt(list(relPath, { max: 8 })),
    causation: opt(str({ pattern: /^msg_[0-9A-Z]{26}$/ })),
    ttl_s: opt(int({ min: 1, max: 86_400 })),
  }),
  agents__inbox: obj({ since: opt(str({ pattern: /^msg_[0-9A-Z]{26}$/ })), wait_for: opt(agentName), timeout_ms: opt(waitMs) }),
  agents__ping: obj({ agent: req(agentName), note: req(str({ min: 1, max: 512 })) }),
  board__list: obj({}),
  board__add: obj({ task: req(str({ pattern: TASK_ID })), title: req(str({ min: 1, max: 4096 })), files: opt(list(relPath, { max: 32 })) }),
  board__claim: obj({ task: req(str({ pattern: TASK_ID })), expect_version: opt(int({ min: 0 })) }),
  board__release: obj({ task: req(str({ pattern: TASK_ID })) }),
  board__update: obj({ task: req(str({ pattern: TASK_ID })), status: req(enm(["open", "in_progress", "done", "blocked"] as const)), note: req(str({ max: 4096 })) }),
  board__decide: obj({ key: req(str({ min: 1, max: 64 })), text: req(str({ min: 1, max: 4096 })) }),
  board__contract: obj({ name: req(str({ min: 1, max: 64 })), body: req(str({ min: 1, max: 4096 })), expect_version: opt(int({ min: 0 })) }),
  topic__subscribe: obj({ topic: req(str({ pattern: NAME32 })) }),
  topic__publish: obj({ topic: req(str({ pattern: NAME32 })), kind: req(sendKind), text: req(text) }),
  a2a__call: obj({ agent: req(str({ pattern: NAME32 })), text: req(text) }),
  a2a__reply: obj({
    agent: req(str({ pattern: NAME32 })),
    out: req(str({ min: 1 })),
    text: opt(str({ max: 65_536 })),
    state: opt(str({ max: 64 })),
    error: opt(str({ max: 4096 })),
  }),
};

export type ToolName = keyof typeof ARGS;
export type ArgsOf<T extends ToolName> = ReturnType<(typeof ARGS)[T]["parse"]>;

const DESCRIPTIONS: Record<Exclude<ToolName, "a2a__reply">, string> = {
  agents__catalog: "List exact harness/model/funding combinations on allowed machines, their availability and the authorized API helper allowance. Call this before spawning; use these names exactly.",
  agents__spawn: "Start a child agent on any harness with a brief. The brief needs a goal, acceptance criteria and a report format; its result is checked against the criteria. node names another machine to run it on.",
  agents__wait: "Wait until the named children finish, for at most timeout_ms. Returns each finished child's result and verdict, the branch and commit that hold its work (or why the work was not returned), and the names still pending; call again until none are.",
  agents__status: "The state, spend and result of the named agents, or of your children.",
  agents__cancel: "Stop a descendant and its whole subtree.",
  agents__send: "Send a small message (request or inform) to your parent, a child, a roster agent, all children or a topic.",
  agents__inbox: "Read the messages sent to you. wait_for blocks until that agent sends you something or finishes.",
  agents__ping: "Nudge a descendant, or a roster peer at most once a minute, with a short attributed note.",
  board__list: "The tree's task board: tasks, decisions and contracts.",
  board__add: "Add a task to the board.",
  board__claim: "Claim an open task; exactly one claimant wins.",
  board__release: "Release a task you claimed.",
  board__update: "Set the status and note of a task you claimed.",
  board__decide: "Record a decision under a key.",
  board__contract: "Write an interface contract; expect_version guards against overwriting a newer one.",
  topic__subscribe: "Receive what is published to a topic in this tree.",
  topic__publish: "Publish a small message to a topic's subscribers.",
  a2a__call: "Call a registered external A2A agent with a text message and return its reply.",
};

export const SERVERS = ["agents", "board", "topic", "a2a"] as const;
export type NativeServer = (typeof SERVERS)[number];

/** The tools a session is offered: every native tool of `servers`. */
export function nativeTools(servers: readonly NativeServer[] = SERVERS): NativeTool[] {
  return (Object.keys(DESCRIPTIONS) as (keyof typeof DESCRIPTIONS)[])
    .filter((name) => servers.includes(name.split("__")[0] as NativeServer))
    .map((name) => {
      const [server, tool] = name.split("__") as [string, string];
      return { server, tool, description: DESCRIPTIONS[name], input_schema: ARGS[name].schema } as NativeTool;
    });
}

export function parseArgs<T extends ToolName>(tool: T, args: unknown): ArgsOf<T> {
  return ARGS[tool].parse(args ?? {}, "$") as ArgsOf<T>;
}

export const isTool = (t: string): t is ToolName => t in ARGS;
