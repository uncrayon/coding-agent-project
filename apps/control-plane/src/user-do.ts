import type {
  CreateSessionRequest,
  DeviceId,
  MeResponse,
  NodeId,
  PairCodesResponse,
  PairKind,
  SessionId,
} from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import { config, registry, session, type Env } from "./env.ts";
import type { Effort, SummaryM2 } from "./pending-protocol.ts";
import type { InitArgs } from "./session-do.ts";
import { formatCode, ID_DIGITS, isLive, MAX_FAILURES, MAX_LIVE_PER_KIND, newSalt, pbkdf2, randomDigits, SECRET_DIGITS, verify, type CodeRow } from "./pairing.ts";
import { fail, iso, Meta, migrate, randomToken, sha256Hex, ulid, type Failure } from "./util.ts";

const SCHEMA = [
  [
    `CREATE TABLE devices(device_id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('node','device')), name TEXT,
       credential_kind TEXT CHECK (credential_kind IN ('token_sha256','ed25519')), credential TEXT UNIQUE,
       created_at TEXT, last_seen TEXT, revoked_at TEXT)`,
    `CREATE TABLE pairing_codes(code_sha256 TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('node','device')),
       created_by TEXT, expires_at INTEGER, claimed_by TEXT)`,
    "CREATE TABLE claim_attempts(bucket TEXT PRIMARY KEY, window_start INTEGER, failures INTEGER)",
    `CREATE TABLE sessions(session TEXT PRIMARY KEY, title TEXT, state TEXT, node TEXT, harness TEXT, model TEXT,
       created_at TEXT, updated_at TEXT, last_seq INTEGER, pending_approvals INTEGER)`,
    "CREATE TABLE create_requests(client_request_id TEXT PRIMARY KEY, session TEXT, init_done INTEGER, request TEXT)",
    "CREATE TABLE objects(name TEXT PRIMARY KEY, class TEXT, created_at TEXT)",
  ],
  [
    "DROP TABLE claim_attempts",
    "DROP TABLE pairing_codes",
    `CREATE TABLE pairing_codes(id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('node','device')), salt TEXT, hash TEXT,
       created_by TEXT, expires_at INTEGER, failures INTEGER NOT NULL DEFAULT 0, closed_by TEXT)`,
    "ALTER TABLE sessions ADD COLUMN effort TEXT",
    "ALTER TABLE sessions ADD COLUMN registry_version INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE sessions ADD COLUMN spend_nanousd INTEGER NOT NULL DEFAULT 0",
  ],
];

const TERMINAL = "('done','failed','cancelled')";
const LAST_SEEN_EVERY_MS = 60_000;
const INIT_RETRY_MS = 1_000;

export type ClaimResult = { ok: true; kind: PairKind; id: string; token: string } | ({ ok: false } & Failure);

type Row = Record<string, SqlValue>;

/** The single user's registry: credentials, pairing codes, session list and object names. */
export class UserDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private meta: Meta;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.meta = new Meta(this.sql);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(this.sql, SCHEMA);
      await this.scheduleAlarm();
    });
  }

  private one(query: string, ...b: SqlValue[]): Row | undefined {
    return this.sql.exec(query, ...b).toArray()[0];
  }

  /** Records each bootstrap code the first time this object sees it; the hour runs from then. */
  private seeBootstrap(now: number): void {
    const cfg = config(this.env);
    for (const b of cfg.bootstrap) {
      this.sql.exec(
        "INSERT OR IGNORE INTO pairing_codes(id, kind, salt, hash, created_by, expires_at) VALUES (?, ?, ?, ?, 'bootstrap', ?)",
        b.id,
        b.kind,
        b.salt,
        b.hash,
        now + cfg.bootstrapTtlMs,
      );
    }
  }

  private bootstrapAlive(kind: PairKind): boolean {
    if (this.meta.get(`bootstrap_dead_${kind}`)) return false;
    return !this.one("SELECT 1 FROM devices WHERE kind = ? AND revoked_at IS NULL", kind);
  }

  private code(id: string): CodeRow | undefined {
    const r = this.one("SELECT * FROM pairing_codes WHERE id = ?", id);
    return r && ({ ...r, expires_at: Number(r.expires_at), failures: Number(r.failures) } as unknown as CodeRow);
  }

  /**
   * One claim costs at most one PBKDF2, run outside the transaction; the transaction then
   * re-reads the row, so a code burned or claimed meanwhile is not claimed twice.
   */
  async claim(code: string, kind: PairKind, name: string): Promise<ClaimResult> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => this.seeBootstrap(now));
    const verdict = await verify((id) => this.code(id), pbkdf2, code, kind, now, (k) => this.bootstrapAlive(k));
    const token = randomToken();
    const credential = await sha256Hex(token);
    const unauthorized: ClaimResult = { ok: false, ...fail(401, { error: "unauthorized" }) };
    if (verdict.kind === "no_code") return unauthorized;
    return this.ctx.storage.transactionSync((): ClaimResult => {
      const row = this.code(verdict.row.id);
      if (!row || !isLive(row, now)) return unauthorized;
      if (verdict.kind === "wrong_secret") {
        const failures = row.failures + 1;
        this.sql.exec("UPDATE pairing_codes SET failures = ?, closed_by = ? WHERE id = ?", failures, failures >= MAX_FAILURES ? "burned" : null, row.id);
        return unauthorized;
      }
      const id = `${kind}:${ulid(now)}`;
      this.sql.exec("INSERT INTO devices VALUES (?, ?, ?, 'token_sha256', ?, ?, ?, NULL)", id, kind, name, credential, iso(now), iso(now));
      this.sql.exec("UPDATE pairing_codes SET closed_by = ? WHERE id = ?", id, row.id);
      this.meta.set(`bootstrap_dead_${kind}`, 1);
      if (kind === "node") this.sql.exec("INSERT OR IGNORE INTO objects VALUES (?, 'NodeDO', ?)", id, iso(now));
      return { ok: true, kind, id, token };
    });
  }

  /** A fresh code with an id no row holds. At most MAX_LIVE_PER_KIND minted codes of a kind are live at once. */
  async mintCode(by: DeviceId, kind: PairKind): Promise<PairCodesResponse | Failure> {
    const secret = randomDigits(SECRET_DIGITS);
    const salt = newSalt();
    const hash = await pbkdf2(secret, salt);
    const now = Date.now();
    const expires = now + config(this.env).codeTtlMs;
    const result = this.ctx.storage.transactionSync((): PairCodesResponse | Failure => {
      this.seeBootstrap(now);
      const live = this.one(
        "SELECT count(*) AS n FROM pairing_codes WHERE kind = ? AND created_by != 'bootstrap' AND closed_by IS NULL AND expires_at > ?",
        kind,
        now,
      )!;
      if (Number(live.n) >= MAX_LIVE_PER_KIND) return fail(429, { error: "rate_limited" });
      let id: string;
      do id = randomDigits(ID_DIGITS);
      while (this.one("SELECT 1 FROM pairing_codes WHERE id = ?", id));
      this.sql.exec("INSERT INTO pairing_codes(id, kind, salt, hash, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)", id, kind, salt, hash, by, expires);
      return { code: formatCode(id, secret), expires_at: iso(expires) };
    });
    await this.scheduleAlarm();
    return result;
  }

  /** The credential's owner when it is an unrevoked token of `kind`, else null. */
  authenticate(credentialSha256: string, kind: PairKind): string | null {
    const row = this.one(
      "SELECT device_id, last_seen FROM devices WHERE credential = ? AND credential_kind = 'token_sha256' AND kind = ? AND revoked_at IS NULL",
      credentialSha256,
      kind,
    );
    if (!row) return null;
    const now = Date.now();
    if (now - Date.parse(String(row.last_seen)) > LAST_SEEN_EVERY_MS) {
      this.sql.exec("UPDATE devices SET last_seen = ? WHERE device_id = ?", iso(now), String(row.device_id));
    }
    return String(row.device_id);
  }

  me(device: DeviceId): MeResponse {
    const row = this.one("SELECT name FROM devices WHERE device_id = ?", device);
    return { device, name: String(row?.name ?? "") };
  }

  listNodes(): { node: NodeId; name: string; last_seen: string }[] {
    return this.sql
      .exec<{ device_id: string; name: string; last_seen: string }>(
        "SELECT device_id, name, last_seen FROM devices WHERE kind = 'node' AND revoked_at IS NULL ORDER BY created_at",
      )
      .toArray()
      .map((r) => ({ node: r.device_id as NodeId, name: r.name, last_seen: r.last_seen }));
  }

  async createSession(device: DeviceId, req: CreateSessionRequest & { effort: Effort | null }): Promise<{ session: SessionId } | Failure> {
    const existing = this.one("SELECT session, init_done, request FROM create_requests WHERE client_request_id = ?", req.client_request_id);
    if (existing) {
      if (!existing.init_done) await this.initSession(JSON.parse(String(existing.request)) as InitArgs);
      return { session: existing.session as SessionId };
    }
    const nodeOk = this.one("SELECT 1 FROM devices WHERE device_id = ? AND kind = 'node' AND revoked_at IS NULL", req.node);
    if (!nodeOk || req.repo.node !== req.node) return fail(400, { error: "bad_request" });
    const snapshot = (await registry(this.env).snapshot())!;
    const now = Date.now();
    const args: InitArgs = {
      session: `session:${ulid(now)}` as SessionId,
      node: req.node,
      harness: req.harness,
      model: req.model,
      effort: req.effort,
      registry: snapshot,
      repo: req.repo,
      prompt: req.prompt,
      device,
      created_at: iso(now),
    };
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO create_requests VALUES (?, ?, 0, ?)", req.client_request_id, args.session, JSON.stringify(args));
      this.sql.exec("INSERT INTO objects VALUES (?, 'SessionDO', ?)", args.session, args.created_at);
    });
    await this.initSession(args);
    return { session: args.session };
  }

  private async initSession(args: InitArgs): Promise<void> {
    try {
      const summary = await session(this.env, args.session).init(args);
      this.sql.exec("UPDATE create_requests SET init_done = 1 WHERE session = ?", args.session);
      this.upsertSummary(summary);
    } catch (e) {
      await this.ctx.storage.setAlarm(Date.now() + INIT_RETRY_MS);
      throw e;
    }
  }

  /** Idempotent; a summary older than the stored one is ignored. */
  upsertSummary(s: SummaryM2): void {
    const cur = this.one("SELECT last_seq FROM sessions WHERE session = ?", s.session);
    if (cur && Number(cur.last_seq) > s.last_seq) return;
    this.sql.exec(
      `INSERT OR REPLACE INTO sessions(session, title, state, node, harness, model, created_at, updated_at, last_seq, pending_approvals,
         effort, registry_version, spend_nanousd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      s.session,
      s.title,
      s.state,
      s.node,
      s.harness,
      s.model,
      s.created_at,
      s.updated_at,
      s.last_seq,
      s.pending_approvals,
      s.effort,
      s.registry_version,
      s.spend_nanousd,
    );
  }

  listSessions(): SummaryM2[] {
    return this.sql
      .exec("SELECT * FROM sessions ORDER BY created_at DESC, session DESC")
      .toArray()
      .map(
        (r) =>
          ({
            ...r,
            last_seq: Number(r.last_seq),
            pending_approvals: Number(r.pending_approvals),
            registry_version: Number(r.registry_version),
            spend_nanousd: Number(r.spend_nanousd),
          }) as unknown as SummaryM2,
      );
  }

  nodeSessions(node: NodeId): SessionId[] {
    return this.sql
      .exec<{ session: SessionId }>(`SELECT session FROM sessions WHERE node = ? AND state NOT IN ${TERMINAL}`, node)
      .toArray()
      .map((r) => r.session);
  }

  private async scheduleAlarm(): Promise<void> {
    const pendingInit = this.one("SELECT 1 FROM create_requests WHERE init_done = 0");
    const nextExpiry = this.one("SELECT min(expires_at) AS at FROM pairing_codes WHERE created_by != 'bootstrap'")?.at;
    const want = Math.min(pendingInit ? Date.now() + INIT_RETRY_MS : Infinity, nextExpiry === null || nextExpiry === undefined ? Infinity : Number(nextExpiry));
    if (want === Infinity) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > want) await this.ctx.storage.setAlarm(want);
  }

  async alarm(): Promise<void> {
    this.sql.exec("DELETE FROM pairing_codes WHERE created_by != 'bootstrap' AND (expires_at <= ? OR closed_by IS NOT NULL)", Date.now());
    const pending = this.sql.exec<{ request: string }>("SELECT request FROM create_requests WHERE init_done = 0").toArray();
    for (const row of pending) {
      try {
        await this.initSession(JSON.parse(row.request) as InitArgs);
      } catch {
        // initSession re-armed the alarm.
      }
    }
    await this.scheduleAlarm();
  }
}
