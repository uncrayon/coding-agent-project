// Per-class replication facts (docs/M4-PLAN.md §1.3), as tables. `LOCAL_TABLES` is read by
// scripts/check-hooks.mjs; the rest is read by capture, promotion and the resend route.
import type { EpochEntryBody, ReplClass, ResendCmd } from "@alethio/protocol";
import { createHash } from "node:crypto";
import { step, EMPTY, type Fold } from "../summary.ts";
import type { Sql } from "./capture.ts";

const REPL = ["repl_log", "repl_pending", "repl_state", "repl_quarantine", "local_meta"];

/** Deployment-local tables: never captured, never shipped. */
export const LOCAL_TABLES: Record<ReplClass, readonly string[]> = {
  UserDO: [...REPL, "pairing_codes", "a2a_sends", "login_nonces", "repl_progress", "repl_attached"],
  RegistryDO: REPL,
  SessionDO: REPL,
  SwarmDO: REPL,
  TaskBoardDO: REPL,
  TopicDO: REPL,
  RepoDO: REPL,
};

/**
 * Methods whose command stores only the SHA-256 of its arguments (secrets or bulk). A parked entry
 * holding one is listed for the human to re-issue, never sent.
 */
export const NON_RESENDABLE: Record<ReplClass, readonly string[]> = {
  UserDO: ["mintA2aToken", "addCredential", "mintSourceSecret", "ingestWebhook"],
  RegistryDO: [],
  SessionDO: [],
  SwarmDO: [],
  TaskBoardDO: [],
  TopicDO: [],
  RepoDO: ["receivePack"],
};

const BOARD_ACK_OPS = new Set(["claim", "release", "contract"]);
const field = (o: unknown, k: string): unknown => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined);

/**
 * Commands that answer only once the sync replica holds their entry (`Repl.settle`), read from the
 * command each write stores. The writer and park-and-resend both ask this one predicate: a command
 * it names was answered `ok` only after replication, so a deposed primary that still holds it never
 * acked it (`unacked`, never re-sent; the caller retries with the same key).
 */
export const ACK_REPLICATED: Record<ReplClass, (method: string, args: unknown) => boolean> = {
  UserDO: () => false,
  RegistryDO: () => false,
  SessionDO: () => false,
  SwarmDO: (m, a) => m === "coord" && [...BOARD_ACK_OPS].some((op) => field(a, "tool") === `board__${op}`),
  TaskBoardDO: (m, a) => m === "write" && BOARD_ACK_OPS.has(String(field(field(a, "w"), "op"))),
  TopicDO: () => false,
  RepoDO: (m) => m === "receivePack",
};

/** True when `cmd` answers only after replication (`ACK_REPLICATED`). */
export const ackReplicated = (cls: ReplClass, cmd: ResendCmd): boolean => ACK_REPLICATED[cls](cmd.method, "args" in cmd ? cmd.args : undefined);

const json = (sql: Sql, q: string, ...b: SqlValue[]) => sql.exec<{ value: string }>(q, ...b).toArray()[0]?.value ?? null;

/**
 * The SessionDO's own record of an epoch: `meta.epoch` stamps its later events, and a hand-off or
 * force appends an `epoch` event so the user sees it in the session log.
 */
function sessionEpoch(sql: Sql, body: EpochEntryBody, ts: string): void {
  const info = json(sql, "SELECT value FROM meta WHERE key = 'info'");
  sql.exec("INSERT INTO meta(key, value) VALUES ('epoch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(body.epoch));
  if (!info || body.mode === "initial") return;
  const session = (JSON.parse(info) as { session: string }).session;
  const raw = json(sql, "SELECT value FROM meta WHERE key = 'view'");
  const fold: Fold = raw ? { ...EMPTY, ...(JSON.parse(raw) as Partial<Fold>) } : EMPTY;
  const eid = `cp/${session.slice("session:".length)}/epoch/${body.epoch}`;
  if (sql.exec("SELECT 1 FROM events WHERE eid = ?", eid).toArray().length) return;
  const actor = { kind: "control_plane" };
  const payload = { epoch: body.epoch, primary: body.primary, mode: body.mode, previous: body.previous, ...(body.forced_from ? { forced_from: body.forced_from } : {}) };
  const sha = createHash("sha256")
    .update(JSON.stringify({ v: 1, eid, ts, actor, causation_id: null, node_seq: null, type: "epoch", payload }))
    .digest("hex");
  const seq = fold.last_seq + 1;
  sql.exec(
    "INSERT INTO events VALUES (?, ?, 1, ?, ?, ?, 'cp', 'epoch', ?, ?, NULL, NULL)",
    seq,
    eid,
    ts,
    body.epoch,
    JSON.stringify(actor),
    JSON.stringify(payload),
    sha,
  );
  const event = { v: 1, seq, eid, ts, epoch: body.epoch, session, actor, causation_id: null, node_seq: null, type: "epoch", payload };
  const next = step(fold, event as unknown as Parameters<typeof step>[1]);
  sql.exec("INSERT INTO meta(key, value) VALUES ('view', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(next));
}

/** Rows a class writes beside the `epochs` row in an epoch entry. */
export const ON_EPOCH: Partial<Record<ReplClass, (sql: Sql, body: EpochEntryBody, ts: string) => void>> = {
  SessionDO: sessionEpoch,
};

/**
 * How the resend route calls each resendable method: the names of its parameters, in order, as
 * the call site wrote them into `resend(method, {…}, key)`; "*" passes the whole object.
 * Mutable writes without a caller's request id store a generated `writeId` and replay it here:
 * repeating a value is a new write, while resending one write keeps its original key.
 */
export const RESEND: Record<ReplClass, Record<string, readonly string[] | "*">> = {
  UserDO: {
    createSession: ["device", "req", "o"],
    revokeA2aTokens: ["endpoint", "writeId"],
    a2aCreate: "*",
    createChild: "*",
    registerObject: ["name", "cls"],
    enroll: "*",
    putSource: "*",
    dismissWorkItem: "*",
    putDeployment: "*",
    putSettings: ["s", "writeId"],
    revokeSelf: ["device"],
    removeNode: ["target"],
  },
  RegistryDO: { put: ["item", "device", "writeId"], remove: ["kind", "name", "device", "writeId"] },
  SessionDO: { append: ["from", "events"], appendCp: ["drafts"], nodeRemoved: ["gone"], endUnstarted: ["state", "detail"], decide: ["device", "d"], cancel: ["device", "clientRequestId"], closeRequest: "*", message: ["device", "req"] },
  SwarmDO: { coord: ["sessionId", "call", "tool", "rawArgs", "fork"], kill: ["name", "reason", "by"], progress: ["sessionId", "items", "upto"], lease: ["from", "want", "spent"], stopConversation: ["by", "running"] },
  TaskBoardDO: { write: ["by", "w", "label", "call", "writeId"] },
  TopicDO: { subscribe: ["agent", "session", "writeId"], publish: ["from", "message_id"] },
  RepoDO: { createRepo: ["name", "trunk", "writeId"], setMirror: ["mirror", "writeId"] },
};

/** The positional arguments a stored command calls its method with, or null when it has no adapter. */
export function resendArgs(cls: ReplClass, method: string, stored: unknown): unknown[] | null {
  const shape = RESEND[cls][method];
  if (!shape) return null;
  const args = JSON.parse(JSON.stringify(stored ?? null), (_k, v) => (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && typeof v.$num === "string" ? Number(v.$num) : v));
  if (shape === "*") return [args];
  const o = (args ?? {}) as Record<string, unknown>;
  return shape.map((k) => o[k]);
}

/**
 * What a class re-derives once when this deployment becomes primary: its delivery cursors are
 * deployment-local (empty here), so the class's own alarm re-kicks nodes, re-pushes progress and
 * re-drives outboxes. UserDO also marks every node offline until it says hello here.
 */
export const ON_PROMOTED: Record<ReplClass, { ownAlarm: boolean; sql: readonly string[] }> = {
  UserDO: { ownAlarm: true, sql: ["UPDATE nodes SET online = 0"] },
  RegistryDO: { ownAlarm: false, sql: [] },
  SessionDO: { ownAlarm: true, sql: [] },
  SwarmDO: { ownAlarm: true, sql: [] },
  TaskBoardDO: { ownAlarm: false, sql: [] },
  TopicDO: { ownAlarm: false, sql: [] },
  RepoDO: { ownAlarm: true, sql: [] },
};
