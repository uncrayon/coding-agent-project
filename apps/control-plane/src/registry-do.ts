import type { DeviceId } from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";
import type { RegistryItem, RegistrySnapshot, RegistryVersion } from "@alethio/protocol";

type RegistryKind = RegistryItem["kind"];
import { Alarms, Repl, migrateReplicated, resend } from "./repl/hooks.ts";
import { fail, iso, sha256Hex, ulid, type Failure } from "./util.ts";

const SCHEMA = [
  [
    `CREATE TABLE revisions(version INTEGER PRIMARY KEY, kind TEXT, name TEXT, op TEXT CHECK (op IN ('put','delete')),
       body TEXT, sha256 TEXT, ts TEXT, device TEXT)`,
    "CREATE INDEX revisions_item ON revisions(kind, name, version)",
  ],
];

/** A snapshot travels inside a `start_session` job, which must stay under the 1 MiB frame cap. */
export const MAX_SNAPSHOT_BYTES = 512 << 10;

/** JSON with object keys sorted and no whitespace: the form every registry hash is taken over. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort(byCodePoint)
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Code point order, which equals UTF-8 byte order, so the node sorts the same way. */
function byCodePoint(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}

const byKey = (a: RegistryItem, b: RegistryItem) => byCodePoint(a.kind, b.kind) || byCodePoint(a.name, b.name);

export async function snapshotOf(version: RegistryVersion, items: RegistryItem[]): Promise<RegistrySnapshot> {
  const sorted = [...items].sort(byKey);
  return { version, sha256: await sha256Hex(canonical(sorted)), items: sorted };
}

type Write = { version: RegistryVersion } | Failure;

/** `registry:default`: an event-sourced log of item revisions; a snapshot is the fold up to a version (§1.4). */
export class RegistryDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private alarms: Alarms;
  private repl: Repl;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.alarms = new Alarms(ctx);
    this.repl = new Repl(ctx, env, "RegistryDO", this.alarms);
    migrateReplicated(this.sql, SCHEMA, "RegistryDO");
  }

  private current(): RegistryVersion {
    return (this.sql.exec<{ v: number | null }>("SELECT max(version) AS v FROM revisions").one().v ?? 0) as RegistryVersion;
  }

  private itemsAt(version: RegistryVersion): RegistryItem[] {
    return this.sql
      .exec<{ body: string }>(
        `SELECT r.body FROM revisions r WHERE r.op = 'put' AND r.version =
           (SELECT max(s.version) FROM revisions s WHERE s.kind = r.kind AND s.name = r.name AND s.version <= ?)`,
        version,
      )
      .toArray()
      .map((r) => JSON.parse(r.body) as RegistryItem);
  }

  private liveSha(kind: RegistryKind, name: string): string | null {
    const r = this.sql
      .exec<{ op: string; sha256: string }>("SELECT op, sha256 FROM revisions WHERE kind = ? AND name = ? ORDER BY version DESC LIMIT 1", kind, name)
      .toArray()[0];
    return r && r.op === "put" ? r.sha256 : null;
  }

  /** The snapshot at `version` (default: current), or null for a version not yet written. */
  async snapshot(version?: RegistryVersion): Promise<RegistrySnapshot | null> {
    const current = this.current();
    const v = version ?? current;
    if (v < 0 || v > current) return null;
    return snapshotOf(v, this.itemsAt(v));
  }

  /** Appends a `put`. Putting the live item again is a no-op that returns the current version. */
  async put(item: RegistryItem, device: DeviceId, writeId = ulid()): Promise<Write> {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      const body = canonical(item);
      const sha = await sha256Hex(body);
      return this.ctx.storage.transactionSync((): Write => {
        const current = this.current();
        if (this.liveSha(item.kind, item.name) === sha) return { version: current };
        const items = [...this.itemsAt(current).filter((i) => i.kind !== item.kind || i.name !== item.name), item];
        const size = new TextEncoder().encode(canonical({ version: current + 1, sha256: sha, items })).length;
        if (size > MAX_SNAPSHOT_BYTES) return fail(413, { error: "too_large" });
        return { version: this.append(item.kind, item.name, "put", body, sha, device) };
      });
    } finally {
      this.repl.commit(resend("put", { item, device, writeId }, writeId));
    }
  }

  async remove(kind: RegistryKind, name: string, device: DeviceId, writeId = ulid()): Promise<Write> {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      return this.ctx.storage.transactionSync((): Write => {
        if (this.liveSha(kind, name) === null) return fail(404, { error: "not_found" });
        return { version: this.append(kind, name, "delete", null, null, device) };
      });
    } finally {
      this.repl.commit(resend("remove", { kind, name, device, writeId }, writeId));
    }
  }

  private append(kind: RegistryKind, name: string, op: "put" | "delete", body: string | null, sha: string | null, device: DeviceId): RegistryVersion {
    const version = (this.current() + 1) as RegistryVersion;
    this.sql.exec("INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?, ?)", version, kind, name, op, body, sha, iso(), device);
    return version;
  }

  async alarm(): Promise<void> {
    for (const key of this.alarms.due(Date.now())) if (key === "repl") await this.repl.onAlarm();
  }
}
