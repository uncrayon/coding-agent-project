// TopicDO `topic:<root ulid>:<name>` (M3 §8.4): pub/sub inside one tree. It keeps the subscriber
// list and a log of what was published; SwarmDO delivers each publication to the subscribers'
// inboxes, so delivery, validation and pair rounds stay in one place.
import type { AgentName, SessionId } from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";
import { iso, migrate } from "./util.ts";

const SCHEMA = [["CREATE TABLE log(seq INTEGER PRIMARY KEY, ts TEXT, op TEXT, payload TEXT)", "CREATE TABLE subscribers(agent TEXT PRIMARY KEY, session TEXT)"]];

export class TopicDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    migrate(this.sql, SCHEMA);
  }

  subscribe(agent: AgentName, session: SessionId): void {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT OR REPLACE INTO subscribers VALUES (?, ?)", agent, session);
      this.sql.exec("INSERT INTO log(ts, op, payload) VALUES (?, 'subscribe', ?)", iso(), JSON.stringify({ agent, session }));
    });
  }

  /** Records a publication and returns who receives it: every subscriber but the sender. */
  publish(from: AgentName, message_id: string): { agent: AgentName; session: SessionId }[] {
    this.sql.exec("INSERT INTO log(ts, op, payload) VALUES (?, 'publish', ?)", iso(), JSON.stringify({ from, message_id }));
    return this.subscribers().filter((s) => s.agent !== from);
  }

  subscribers(): { agent: AgentName; session: SessionId }[] {
    return this.sql.exec<{ agent: AgentName; session: SessionId }>("SELECT agent, session FROM subscribers ORDER BY agent").toArray();
  }
}
