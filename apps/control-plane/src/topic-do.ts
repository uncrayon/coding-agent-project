// TopicDO `topic:<root ulid>:<name>` (M3 §8.4): pub/sub inside one tree. It keeps the subscriber
// list and a log of what was published; SwarmDO delivers each publication to the subscribers'
// inboxes, so delivery, validation and pair rounds stay in one place.
import type { AgentName, SessionId } from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";
import { Alarms, ReadOnlyError, Repl, migrateReplicated, resend } from "./repl/hooks.ts";
import { iso, ulid } from "./util.ts";

const SCHEMA = [["CREATE TABLE log(seq INTEGER PRIMARY KEY, ts TEXT, op TEXT, payload TEXT)", "CREATE TABLE subscribers(agent TEXT PRIMARY KEY, session TEXT)"]];

export class TopicDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private alarms: Alarms;
  private repl: Repl;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.alarms = new Alarms(ctx);
    this.repl = new Repl(ctx, env, "TopicDO", this.alarms);
    migrateReplicated(this.sql, SCHEMA, "TopicDO");
  }

  subscribe(agent: AgentName, session: SessionId, writeId = ulid()): void {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("INSERT INTO subscribers VALUES (?, ?) ON CONFLICT(agent) DO UPDATE SET session = excluded.session", agent, session);
        this.sql.exec("INSERT INTO log(ts, op, payload) VALUES (?, 'subscribe', ?)", iso(), JSON.stringify({ agent, session }));
      });
    } finally {
      this.repl.commit(resend("subscribe", { agent, session, writeId }, writeId));
    }
  }

  /** Records a publication and returns who receives it: every subscriber but the sender. */
  publish(from: AgentName, message_id: string): { agent: AgentName; session: SessionId }[] {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      this.sql.exec("INSERT INTO log(ts, op, payload) VALUES (?, 'publish', ?)", iso(), JSON.stringify({ from, message_id }));
      return this.subscribers().filter((s) => s.agent !== from);
    } finally {
      this.repl.commit(resend("publish", { from, message_id }, message_id));
    }
  }

  subscribers(): { agent: AgentName; session: SessionId }[] {
    return this.sql.exec<{ agent: AgentName; session: SessionId }>("SELECT agent, session FROM subscribers ORDER BY agent").toArray();
  }

  async alarm(): Promise<void> {
    for (const key of this.alarms.due(Date.now())) if (key === "repl") await this.repl.onAlarm();
  }
}
