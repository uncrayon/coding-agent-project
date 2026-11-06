import type { ApiError } from "@alethio/protocol";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now = Date.now()): string {
  let time = "";
  for (let t = now, i = 0; i < 10; i++, t = Math.floor(t / 32)) time = CROCKFORD[t % 32] + time;
  const rand = crypto.getRandomValues(new Uint8Array(16));
  let tail = "";
  for (const b of rand) tail += CROCKFORD[b % 32];
  return time + tail;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export const iso = (ms = Date.now()) => new Date(ms).toISOString();

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export type Failure = { status: number; error: ApiError; headers?: Record<string, string> };
export const fail = (status: number, error: ApiError, headers?: Record<string, string>): Failure =>
  headers ? { status, error, headers } : { status, error };
export const failure = (f: Failure) => json(f.error, f.status, f.headers);

/**
 * Brings a Durable Object's tables to the latest schema. `steps[i]` moves version i to i + 1.
 * Every DO calls this on wake, so an object last touched by an older build migrates forward.
 */
export function migrate(sql: SqlStorage, steps: string[][]): void {
  sql.exec("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)");
  const row = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").toArray()[0];
  for (let v = row ? Number(row.value) : 0; v < steps.length; v++) {
    for (const stmt of steps[v]!) sql.exec(stmt);
    sql.exec("INSERT INTO meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(v + 1));
  }
}

/** Key-value rows in `meta` (replicated) or `local_meta` (deployment-local, M4). */
export class Meta {
  private sql: SqlStorage;
  private table: "meta" | "local_meta";
  constructor(sql: SqlStorage, table: "meta" | "local_meta" = "meta") {
    this.sql = sql;
    this.table = table;
  }
  get(key: string): string | null {
    return this.sql.exec<{ value: string }>(`SELECT value FROM ${this.table} WHERE key = ?`, key).toArray()[0]?.value ?? null;
  }
  num(key: string): number {
    return Number(this.get(key) ?? 0);
  }
  set(key: string, value: string | number): void {
    this.sql.exec(`INSERT INTO ${this.table}(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, String(value));
  }
}

/**
 * A WebSocket accepted and closed at once with `code`: a browser cannot read the status of a
 * failed upgrade, but it can read a close code.
 */
export function closedSocket(code: number, reason: string): Response {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(code, reason);
  return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
}

/** Close codes on the session stream for requests it will never serve; the PWA stops retrying on each. */
export const STREAM_CLOSE = { unauthorized: 4401, forbidden: 4403, notFound: 4404 } as const;
