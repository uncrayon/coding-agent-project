import { DurableObject } from "cloudflare:workers";

export class Ledger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, amount INTEGER NOT NULL)",
    );
  }

  append(amount) {
    this.ctx.storage.sql.exec("INSERT INTO entries (amount) VALUES (?)", amount);
    const row = this.ctx.storage.sql
      .exec("SELECT COUNT(*) AS n, SUM(amount) AS total FROM entries")
      .one();
    return { entries: row.n, total: row.total, ledgerName: this.ctx.id.name ?? null };
  }
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL);
    `);
  }

  sqlPut(k, v) {
    this.ctx.storage.sql.exec(
      "INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
      k,
      v,
    );
    return this.sqlDump();
  }

  sqlDump() {
    const rows = this.ctx.storage.sql.exec("SELECT k, v FROM kv ORDER BY k").toArray();
    const cursor = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM kv");
    return { rows, count: cursor.one().n, columnNames: cursor.columnNames };
  }

  whoami() {
    return { id: this.ctx.id.toString(), name: this.ctx.id.name ?? null };
  }

  bump() {
    this.ctx.storage.sql.exec("INSERT INTO events (kind) VALUES ('bump')");
    return this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM events WHERE kind = 'bump'").one().n;
  }

  async armAlarm(delayMs) {
    await this.ctx.storage.setAlarm(Date.now() + delayMs);
    return { armed: (await this.ctx.storage.getAlarm()) !== null };
  }

  async alarm(info) {
    this.ctx.storage.sql.exec("INSERT INTO events (kind) VALUES ('alarm')");
  }

  async alarmStatus() {
    const fired = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM events WHERE kind = 'alarm'").one().n;
    return { fired, pending: (await this.ctx.storage.getAlarm()) !== null };
  }

  async relay(amount) {
    const ledger = this.env.LEDGER.getByName(this.ctx.id.name);
    return ledger.append(amount);
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ["observer"]);
    server.serializeAttachment({ joinedAt: "attached" });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    this.ctx.storage.sql.exec("INSERT INTO events (kind) VALUES ('ws')");
    const n = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM events WHERE kind = 'ws'").one().n;
    ws.send(
      JSON.stringify({
        echo: String(message),
        persistedFrames: n,
        sockets: this.ctx.getWebSockets().length,
        taggedSockets: this.ctx.getWebSockets("observer").length,
        attachment: ws.deserializeAttachment(),
      }),
    );
  }

  async webSocketClose(ws, code, reason) {
    ws.close(code, reason);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, route, name] = url.pathname.split("/");
    if (!name) return new Response("missing name", { status: 400 });
    const room = env.ROOM.getByName(name);
    const q = url.searchParams;
    switch (route) {
      case "sql-put":
        return Response.json(await room.sqlPut(q.get("k"), q.get("v")));
      case "sql-get":
        return Response.json(await room.sqlDump());
      case "addr": {
        const viaId = env.ROOM.get(env.ROOM.idFromName(name));
        const first = await viaId.bump();
        const second = await room.bump();
        const who = await room.whoami();
        const derived = env.ROOM.idFromName(name);
        return Response.json({
          first,
          second,
          idMatchesDerived: who.id === derived.toString(),
          idEquals: derived.equals(env.ROOM.idFromName(name)),
          idRoundTrips: env.ROOM.idFromString(who.id).toString() === who.id,
          idFormat: /^[0-9a-f]{64}$/.test(who.id) ? "64-hex" : `other(${who.id.length})`,
          ctxIdName: who.name,
          otherNameDiffers: env.ROOM.idFromName(name + "-other").toString() !== who.id,
        });
      }
      case "alarm-arm":
        return Response.json(await room.armAlarm(Number(q.get("ms") ?? "1000")));
      case "alarm-status":
        return Response.json(await room.alarmStatus());
      case "rpc":
        return Response.json(await room.relay(Number(q.get("amount"))));
      case "ws":
        return room.fetch(request);
      default:
        return new Response("not found", { status: 404 });
    }
  },
};
