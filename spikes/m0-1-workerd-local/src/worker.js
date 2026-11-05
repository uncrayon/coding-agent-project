import { DurableObject } from "cloudflare:workers";

export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, body TEXT, at INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS fired (scheduled INTEGER, fired_at INTEGER, retry INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER)`);
  }

  async fetch(req) {
    const url = new URL(req.url);
    const q = url.searchParams;
    switch (url.pathname) {
      case "/write": {
        const id = q.get("id");
        const pad = "x".repeat(Number(q.get("bytes") ?? 64));
        this.sql.exec(`INSERT INTO events (id, body, at) VALUES (?, ?, ?)`, id, pad, Date.now());
        return Response.json({ id });
      }
      case "/count": {
        const row = this.sql.exec(`SELECT count(*) AS n FROM events`).one();
        return Response.json(row);
      }
      case "/ids": {
        const ids = this.sql.exec(`SELECT id FROM events`).toArray().map((r) => r.id);
        return Response.json(ids);
      }
      case "/set-alarm": {
        const at = Date.now() + Number(q.get("ms"));
        this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES ('scheduled', ?)`, at);
        await this.ctx.storage.setAlarm(at);
        return Response.json({ scheduled: at });
      }
      case "/alarm-state": {
        const pending = await this.ctx.storage.getAlarm();
        const fired = this.sql.exec(`SELECT scheduled, fired_at, retry FROM fired`).toArray();
        return Response.json({ pending, fired });
      }
      case "/pragma": {
        try {
          return Response.json(this.sql.exec(`PRAGMA ${q.get("p")}`).toArray());
        } catch (e) {
          return Response.json({ error: String(e) });
        }
      }
      default:
        return new Response("not found", { status: 404 });
    }
  }

  async alarm(info) {
    const scheduled = this.sql.exec(`SELECT v FROM meta WHERE k = 'scheduled'`).toArray()[0]?.v ?? null;
    this.sql.exec(`INSERT INTO fired (scheduled, fired_at, retry) VALUES (?, ?, ?)`, scheduled, Date.now(), info?.retryCount ?? 0);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/ping") return new Response("pong");
    const name = url.searchParams.get("do") ?? "main";
    if (url.pathname === "/id") return new Response(env.STORE.idFromName(name).toString());
    return env.STORE.get(env.STORE.idFromName(name)).fetch(req);
  },
};
