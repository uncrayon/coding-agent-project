// TaskBoardDO `board:<root ulid>` (M3 §8.4): one tree's tasks, decisions and interface
// contracts. A Durable Object runs one request at a time, so a claim reads and writes its task in
// one synchronous transaction: compare-and-set.
import type { AgentName, BoardTask, BoardView } from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";
import { ackReplicated } from "./repl/classes.ts";
import { Alarms, ReadOnlyError, Repl, UNKNOWN_OUTCOME, migrateReplicated, resend } from "./repl/hooks.ts";
import { iso, Meta, type Failure } from "./util.ts";

const SCHEMA = [
  [
    "CREATE TABLE log(seq INTEGER PRIMARY KEY, ts TEXT, op TEXT, payload TEXT)",
    "CREATE TABLE tasks(id TEXT PRIMARY KEY, title TEXT, status TEXT, claimed_by TEXT, files TEXT, note TEXT, version INTEGER, label TEXT)",
    "CREATE TABLE decisions(key TEXT PRIMARY KEY, text TEXT, by TEXT, version INTEGER, label TEXT)",
    "CREATE TABLE contracts(name TEXT PRIMARY KEY, body TEXT, by TEXT, version INTEGER, label TEXT)",
  ],
  ["CREATE TABLE calls(call TEXT PRIMARY KEY, result TEXT NOT NULL)"],
];

export type BoardRefusal = "already_claimed" | "not_owner" | "version_conflict" | "not_found" | "exists";

export type BoardWrite =
  | { op: "add"; task: string; title: string; files: string[] }
  | { op: "claim"; task: string; expect_version: number | null }
  | { op: "release"; task: string }
  | { op: "update"; task: string; status: BoardTask["status"]; note: string }
  | { op: "decide"; key: string; text: string }
  | { op: "contract"; name: string; body: string; expect_version: number | null };

export interface BoardResult {
  ok: boolean;
  refusal: BoardRefusal | null;
  version: number;
  key: string;
  view: BoardView;
}

type TaskRow = { id: string; title: string; status: BoardTask["status"]; claimed_by: string | null; files: string; note: string; version: number; label: string | null };

export class TaskBoardDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private alarms: Alarms;
  private repl: Repl;
  private meta: Meta;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.alarms = new Alarms(ctx);
    this.repl = new Repl(ctx, env, "TaskBoardDO", this.alarms);
    this.meta = new Meta(this.sql);
    migrateReplicated(this.sql, SCHEMA, "TaskBoardDO");
  }

  view(): BoardView {
    const tasks = this.sql.exec<TaskRow>("SELECT * FROM tasks ORDER BY id").toArray();
    return {
      version: this.meta.num("version"),
      tasks: tasks.map((t) => ({ ...t, claimed_by: t.claimed_by as AgentName | null, files: JSON.parse(t.files) as string[], label: t.label === "flagged" ? "flagged" : null })),
      decisions: this.sql
        .exec<{ key: string; text: string; by: string; version: number; label: string | null }>("SELECT * FROM decisions ORDER BY key")
        .toArray()
        .map((d) => ({ ...d, by: d.by as AgentName, label: d.label === "flagged" ? "flagged" : null })),
      contracts: this.sql
        .exec<{ name: string; body: string; by: string; version: number; label: string | null }>("SELECT * FROM contracts ORDER BY name")
        .toArray()
        .map((c) => ({ ...c, by: c.by as AgentName, label: c.label === "flagged" ? "flagged" : null })),
    };
  }

  contractVersions(names: string[]): { name: string; version: number }[] | null {
    const out: { name: string; version: number }[] = [];
    for (const name of names) {
      const r = this.sql.exec<{ version: number }>("SELECT version FROM contracts WHERE name = ?", name).toArray()[0];
      if (!r) return null;
      out.push({ name, version: r.version });
    }
    return out;
  }

  /**
   * One write by agent `by`. `label` marks text the communication validator flagged. `call` is the
   * hub's call id: a repeated call answers its first result. Claims, releases and contracts answer
   * only once the sync replica holds them (`ACK_REPLICATED`), else `UNKNOWN_OUTCOME`, and the caller
   * retries with the same call id.
   */
  async write(by: AgentName, w: BoardWrite, label: "flagged" | null, call: string | null = null): Promise<BoardResult | Failure> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    const cmd = resend("write", { by, w, label, call }, call ?? `${by}/${w.op}/${"task" in w ? w.task : "key" in w ? w.key : w.name}`);
    let result: BoardResult;
    try {
      result = this.ctx.storage.transactionSync((): BoardResult => {
        const first = call ? this.sql.exec<{ result: string }>("SELECT result FROM calls WHERE call = ?", call).toArray()[0] : undefined;
        if (first) return { ...(JSON.parse(first.result) as Omit<BoardResult, "view">), view: this.view() };
        const r = this.apply(by, w, label);
        if (call) this.sql.exec("INSERT INTO calls(call, result) VALUES (?, ?)", call, JSON.stringify({ ok: r.ok, refusal: r.refusal, version: r.version, key: r.key }));
        return r;
      });
    } finally {
      this.repl.commit(cmd);
    }
    if (ackReplicated("TaskBoardDO", cmd) && (await this.repl.settle()) === "unknown") return UNKNOWN_OUTCOME;
    return result;
  }

  private apply(by: AgentName, w: BoardWrite, label: "flagged" | null): BoardResult {
    const version = this.meta.num("version");
    const done = (refusal: BoardRefusal | null, key: string): BoardResult => {
      const v = refusal ? version : version + 1;
      if (!refusal) {
        this.meta.set("version", v);
        this.sql.exec("INSERT INTO log(ts, op, payload) VALUES (?, ?, ?)", iso(), w.op, JSON.stringify({ by, ...w }));
      }
      return { ok: !refusal, refusal, version: v, key, view: this.view() };
    };
    const task = (id: string) => this.sql.exec<TaskRow>("SELECT * FROM tasks WHERE id = ?", id).toArray()[0];
    switch (w.op) {
      case "add": {
        if (task(w.task)) return done("exists", w.task);
        this.sql.exec("INSERT INTO tasks VALUES (?, ?, 'open', NULL, ?, '', ?, ?)", w.task, w.title, JSON.stringify(w.files), version + 1, label);
        return done(null, w.task);
      }
      case "claim": {
        const t = task(w.task);
        if (!t) return done("not_found", w.task);
        if (w.expect_version !== null && t.version !== w.expect_version) return done("version_conflict", w.task);
        if (t.claimed_by !== null && t.claimed_by !== by) return done("already_claimed", w.task);
        this.sql.exec("UPDATE tasks SET claimed_by = ?, status = 'in_progress', version = ? WHERE id = ?", by, version + 1, w.task);
        return done(null, w.task);
      }
      case "release": {
        const t = task(w.task);
        if (!t) return done("not_found", w.task);
        if (t.claimed_by !== by) return done("not_owner", w.task);
        this.sql.exec("UPDATE tasks SET claimed_by = NULL, status = 'open', version = ? WHERE id = ?", version + 1, w.task);
        return done(null, w.task);
      }
      case "update": {
        const t = task(w.task);
        if (!t) return done("not_found", w.task);
        if (t.claimed_by !== by) return done("not_owner", w.task);
        this.sql.exec("UPDATE tasks SET status = ?, note = ?, version = ?, label = ? WHERE id = ?", w.status, w.note, version + 1, label, w.task);
        return done(null, w.task);
      }
      case "decide": {
        this.sql.exec(
          "INSERT INTO decisions VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET text = excluded.text, by = excluded.by, version = excluded.version, label = excluded.label",
          w.key,
          w.text,
          by,
          version + 1,
          label,
        );
        return done(null, w.key);
      }
      case "contract": {
        const c = this.sql.exec<{ version: number }>("SELECT version FROM contracts WHERE name = ?", w.name).toArray()[0];
        if (w.expect_version !== null && (c?.version ?? 0) !== w.expect_version) return done("version_conflict", w.name);
        this.sql.exec(
          "INSERT INTO contracts VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET body = excluded.body, by = excluded.by, version = excluded.version, label = excluded.label",
          w.name,
          w.body,
          by,
          version + 1,
          label,
        );
        return done(null, w.name);
      }
    }
  }

  async alarm(): Promise<void> {
    for (const key of this.alarms.due(Date.now())) if (key === "repl") await this.repl.onAlarm();
  }
}
