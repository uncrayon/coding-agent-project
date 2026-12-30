import type {
  AgentName,
  RegistryItem,
  TreeLimits,
  CreateSessionRequest,
  DeviceId,
  MeResponse,
  NodeId,
  PairCodesResponse,
  SessionId,
  Effort,
  RoleName,
  SessionSummary,
  NodeCapabilities,
  NodeView,
  CpId,
  SessionState,
  TreeRef,
  Seq,
  RegistryVersion,
  ToolRule,
  RegistrySnapshot,
  WebhookOutcome,
  WorkItem,
  WorkItemId,
  SourceName,
  GithubEvent,
  ReplClass,
  SetLoginOutcome,
  SetLoginRequest,
} from "@alethio/protocol";
import { PROVIDER_OF } from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import { config, node, registry, session, swarm, type Env } from "./env.ts";
import { firstRefusal, forbiddenByPolicy, loginOf } from "./logins.ts";
import { loginCandidates, needOf, place, refusal, type Need, type NodeRow } from "./placement.ts";
import { githubSignatureOk, hex, seal, unseal } from "./seal.ts";
import { evaluate, type GithubSource } from "./sources.ts";
import { DEFAULT_LIMITS, enforces, LIMITS_MAX, limitsProblem } from "./limits.ts";
import { SwarmDO, type TreeInit } from "./swarm-do.ts";
import type { InitArgs } from "./session-do.ts";
import { bootstrapTtl, DIES_AT_FIRST_CLAIM, formatCode, Gate, GateRefused, HASH_GAP_MS, ID_DIGITS, isLive, MAX_LIVE_PER_KIND, newSalt, parseCode, pbkdf2, randomDigits, sameHex, SECRET_DIGITS, verify, type CodeRow, type Source } from "./pairing.ts";
import { Alarms, ReadOnlyError, Repl, migrateReplicated, resend, sealed } from "./repl/hooks.ts";
import { DEFAULT_SETTINGS, permissionsOf, scopeOf, type DeviceKind, type Kind, type Permission, type UserSettings } from "./scope.ts";
import { fail, iso, Meta, randomToken, sha256Hex, ulid, type Failure } from "./util.ts";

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
  ["UPDATE pairing_codes SET closed_by = NULL WHERE closed_by = 'burned'", "ALTER TABLE pairing_codes DROP COLUMN failures"],
  ["ALTER TABLE sessions ADD COLUMN tree TEXT", "ALTER TABLE create_requests ADD COLUMN tree TEXT"],
  [
    "CREATE TABLE a2a_tokens(sha256 TEXT PRIMARY KEY, endpoint TEXT, created_at TEXT, revoked_at TEXT)",
    "CREATE TABLE a2a_tasks(session TEXT PRIMARY KEY, endpoint TEXT, rejected INTEGER, created_at TEXT)",
    "CREATE TABLE a2a_sends(sha256 TEXT, at INTEGER)",
  ],
  // M4: what each node last said in its hello, for placement and the Machines view (§1.6).
  ["CREATE TABLE nodes(node TEXT PRIMARY KEY, name TEXT, caps TEXT, cp TEXT, online INTEGER NOT NULL DEFAULT 0, last_seen TEXT)"],
  // M4: GitHub sources (§1.9) and single-use login tickets (§1.11). `login_nonces` is deployment-local.
  [
    "CREATE TABLE source_secrets(name TEXT PRIMARY KEY, sealed BLOB NOT NULL, created_at TEXT)",
    `CREATE TABLE work_items(id TEXT PRIMARY KEY, delivery TEXT NOT NULL UNIQUE, source TEXT, event TEXT, repo TEXT, number INTEGER,
       title TEXT, url TEXT, author TEXT, body TEXT, created_at TEXT, state TEXT)`,
    "CREATE TABLE login_nonces(nonce TEXT PRIMARY KEY, exp INTEGER)",
  ],
  ["ALTER TABLE pairing_codes ADD COLUMN ticket_sha256 TEXT"],
  // M5: the desktop's view-only device (§1.2). SQLite cannot alter a CHECK, so both tables are rebuilt.
  [
    `CREATE TABLE devices_m5(device_id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('node','device','viewer')), name TEXT,
       credential_kind TEXT CHECK (credential_kind IN ('token_sha256','ed25519')), credential TEXT UNIQUE,
       created_at TEXT, last_seen TEXT, revoked_at TEXT)`,
    "INSERT INTO devices_m5 SELECT * FROM devices",
    "DROP TABLE devices",
    "ALTER TABLE devices_m5 RENAME TO devices",
    `CREATE TABLE pairing_codes_m5(id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('node','device','viewer')), salt TEXT, hash TEXT,
       created_by TEXT, expires_at INTEGER, closed_by TEXT, ticket_sha256 TEXT)`,
    "INSERT INTO pairing_codes_m5(id, kind, salt, hash, created_by, expires_at, closed_by, ticket_sha256) SELECT id, kind, salt, hash, created_by, expires_at, closed_by, ticket_sha256 FROM pairing_codes",
    "DROP TABLE pairing_codes",
    "ALTER TABLE pairing_codes_m5 RENAME TO pairing_codes",
  ],
  // M5.1: the desktop's full credential, the user's settings, and each bootstrap code's first sight
  // (docs/M5.1-PLAN.md §1.2). An unclaimed M5 viewer bootstrap code dies here instead of living out its hour.
  [
    `CREATE TABLE devices_m51(device_id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('node','device','viewer','desktop')), name TEXT,
       credential_kind TEXT CHECK (credential_kind IN ('token_sha256','ed25519')), credential TEXT UNIQUE,
       created_at TEXT, last_seen TEXT, revoked_at TEXT)`,
    "INSERT INTO devices_m51 SELECT * FROM devices",
    "DROP TABLE devices",
    "ALTER TABLE devices_m51 RENAME TO devices",
    `CREATE TABLE pairing_codes_m51(id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('node','device','viewer','desktop')), salt TEXT, hash TEXT,
       created_by TEXT, expires_at INTEGER, closed_by TEXT, ticket_sha256 TEXT, first_seen_at INTEGER)`,
    "INSERT INTO pairing_codes_m51(id, kind, salt, hash, created_by, expires_at, closed_by, ticket_sha256) SELECT id, kind, salt, hash, created_by, expires_at, closed_by, ticket_sha256 FROM pairing_codes",
    "UPDATE pairing_codes_m51 SET expires_at = 0 WHERE created_by = 'bootstrap' AND kind = 'viewer' AND closed_by IS NULL",
    "DROP TABLE pairing_codes",
    "ALTER TABLE pairing_codes_m51 RENAME TO pairing_codes",
    "CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "ALTER TABLE sessions ADD COLUMN conversation TEXT",
  ],
  // M5.2: the model source a session was created with, as JSON; null is the gateway.
  ["ALTER TABLE sessions ADD COLUMN source TEXT"],
];

/** Stands in for the device of sessions no device started (inbound A2A); never authenticated. */
const NO_DEVICE = "device:00000000000000000000000000" as DeviceId;

const TERMINAL = "('done','failed','cancelled')";
const LAST_SEEN_EVERY_MS = 60_000;
const INIT_RETRY_MS = 1_000;

export type ClaimResult = { ok: true; kind: Kind; id: string; token: string } | ({ ok: false } & Failure);

type Row = Record<string, SqlValue>;

type CreateOptions = {
  origin?: "human" | "a2a";
  endpoint?: TreeInit["endpoint"];
  servers?: TreeInit["servers"];
  deny?: ToolRule[];
  role?: string | null;
  profile?: string | null;
  prompt_origin?: InitArgs["prompt_origin"];
};

const DEFAULT_MOVE_AFTER_MS = 60_000;

const workItemOf = (r: Record<string, SqlValue>): WorkItem => ({
  id: r.id as WorkItemId,
  source: r.source as SourceName,
  event: r.event as GithubEvent,
  repo: String(r.repo),
  number: Number(r.number),
  title: String(r.title),
  url: String(r.url),
  author: String(r.author),
  body: String(r.body),
  delivery: String(r.delivery),
  created_at: String(r.created_at),
  state: r.state as WorkItem["state"],
});

/** The summary a session has before its first event reaches the list. */
function queuedSummary(a: InitArgs): SessionSummary {
  return {
    session: a.session,
    title: "",
    state: "queued",
    node: a.node,
    harness: a.harness,
    model: a.model,
    created_at: a.created_at,
    updated_at: a.created_at,
    last_seq: 0 as Seq,
    pending_approvals: 0,
    effort: a.effort ?? null,
    registry_version: (a.registry?.version ?? 0) as RegistryVersion,
    spend_nanousd: 0,
    source: a.source ?? null,
    ...(a.tree ? { tree: a.tree } : {}),
  };
}

/** A device row as a successful claim writes it: only the token's hash. */
interface Enrollment {
  device_id: string;
  kind: Kind;
  name: string;
  credential: string;
  at: string;
}

/** The single user's registry: credentials, pairing codes, session list and object names. */
/** `GET /api/pair/state` (§1.3): whether the shell should show a phone code, and until when the code works. */
export interface PairState {
  phone: "unpaired" | "paired" | "locked";
  code_expires_at: string | null;
}

export class UserDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private meta: Meta;
  private alarms: Alarms;
  private repl: Repl;
  private gate = new Gate(pbkdf2, HASH_GAP_MS);
  private creating = new Map<string, Promise<{ session: SessionId } | Failure>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.meta = new Meta(this.sql);
    this.alarms = new Alarms(ctx);
    this.repl = new Repl(ctx, env, "UserDO", this.alarms);
    void ctx.blockConcurrencyWhile(async () => {
      migrateReplicated(this.sql, SCHEMA, "UserDO");
      this.applyPairingEpoch();
      await this.scheduleAlarm();
    });
  }

  private one(query: string, ...b: SqlValue[]): Row | undefined {
    return this.sql.exec(query, ...b).toArray()[0];
  }

  /** Records each bootstrap code the first time this object sees it; its `BOOTSTRAP_TTL_MS` runs from then. */
  private seeBootstrap(now: number): void {
    const cfg = config(this.env);
    for (const b of cfg.bootstrap) {
      this.sql.exec(
        "INSERT OR IGNORE INTO pairing_codes(id, kind, salt, hash, created_by, expires_at, first_seen_at) VALUES (?, ?, ?, ?, 'bootstrap', ?, ?)",
        b.id,
        b.kind,
        b.salt,
        b.hash,
        now + bootstrapTtl(b.kind, cfg.bootstrapTtlMs),
        now,
      );
    }
  }

  /**
   * A pairing reset (M5 §1.3): workerd's epoch above the stored one revokes every phone, desktop and
   * viewer and revives the phone and desktop bootstraps, keeping sessions, nodes and trees. The environment is fixed
   * for a workerd process, so applying it once per object start is applying it before any call.
   */
  private applyPairingEpoch(): void {
    const raw = this.env.ALETHIO_PAIRING_EPOCH;
    const epoch = Number(raw);
    if (!raw || !Number.isSafeInteger(epoch) || epoch <= this.meta.num("pairing_epoch") || this.repl.writable()) return;
    try {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE devices SET revoked_at = ? WHERE kind IN ('device', 'viewer', 'desktop') AND revoked_at IS NULL", iso());
        this.sql.exec("DELETE FROM meta WHERE key IN ('bootstrap_dead_device', 'bootstrap_dead_desktop')");
        this.meta.set("pairing_epoch", epoch);
      });
    } finally {
      this.repl.commit(null);
    }
  }

  private bootstrapAlive(kind: Kind): boolean {
    if (!DIES_AT_FIRST_CLAIM[kind]) return true;
    if (this.meta.get(`bootstrap_dead_${kind}`)) return false;
    return !this.one("SELECT 1 FROM devices WHERE kind = ? AND revoked_at IS NULL", kind);
  }

  private code(id: string): CodeRow | undefined {
    const r = this.one("SELECT * FROM pairing_codes WHERE id = ?", id);
    return r && ({ ...r, expires_at: Number(r.expires_at) } as unknown as CodeRow);
  }

  /**
   * One claim costs at most one PBKDF2, run outside the transaction behind the hash gate; the
   * transaction then re-reads the row, so a code claimed meanwhile is not claimed twice.
   */
  async claim(code: string, kind: Kind, name: string, source: Source = "unknown", ticket: string | null = null): Promise<ClaimResult> {
    const readOnly = this.repl.writable();
    if (readOnly) return { ok: false, ...readOnly };
    const done: { enrolled?: Enrollment } = {};
    try {
      const now = Date.now();
      this.ctx.storage.transactionSync(() => this.seeBootstrap(now));
      const id = parseCode(code)?.id ?? "";
      const lane = ticket ? this.code(id)?.ticket_sha256 : null;
      const ticketed = !!lane && sameHex(await sha256Hex(ticket!), lane);
      let verdict;
      try {
        const hash = (secret: string, salt: string) => (ticketed ? this.gate.runTicket(id, secret, salt) : this.gate.run(source, id, secret, salt));
        verdict = await verify((x) => this.code(x), hash, code, kind, now, (k) => this.bootstrapAlive(k));
      } catch (e) {
        if (e instanceof GateRefused) return { ok: false, ...fail(429, { error: "rate_limited" }) };
        throw e;
      }
      const token = randomToken();
      const credential = await sha256Hex(token);
      const unauthorized: ClaimResult = { ok: false, ...fail(401, { error: "unauthorized" }) };
      if (verdict.kind !== "match") return unauthorized;
      return this.ctx.storage.transactionSync((): ClaimResult => {
        const row = this.code(verdict.row.id);
        if (!row || !isLive(row, Date.now())) return unauthorized;
        if (kind === "node" && this.one("SELECT 1 FROM devices WHERE kind = 'node' AND name = ? AND revoked_at IS NULL", name)) return { ok: false, ...fail(409, { error: "name_taken" }) };
        const e: Enrollment = { device_id: `${kind === "node" ? "node" : "device"}:${ulid(now)}`, kind, name, credential, at: iso(now) };
        this.writeEnrollment(e);
        this.sql.exec("UPDATE pairing_codes SET closed_by = ? WHERE id = ?", e.device_id, row.id);
        done.enrolled = e;
        return { ok: true, kind, id: e.device_id, token };
      });
    } finally {
      this.repl.commit(done.enrolled ? resend("enroll", done.enrolled, done.enrolled.device_id) : null);
    }
  }

  /** The device row a claim wrote (hashes only), so a deposed primary can re-send it (§1.3). Idempotent. */
  enroll(e: Enrollment): { device: string } | Failure {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      this.ctx.storage.transactionSync(() => this.writeEnrollment(e));
      return { device: e.device_id };
    } finally {
      this.repl.commit(resend("enroll", e, e.device_id));
    }
  }

  private writeEnrollment(e: Enrollment): void {
    this.sql.exec(
      "INSERT INTO devices VALUES (?, ?, ?, 'token_sha256', ?, ?, ?, NULL) ON CONFLICT(device_id) DO NOTHING",
      e.device_id,
      e.kind,
      e.name,
      e.credential,
      e.at,
      e.at,
    );
    if (DIES_AT_FIRST_CLAIM[e.kind]) this.meta.set(`bootstrap_dead_${e.kind}`, 1);
    if (e.kind === "node") this.sql.exec("INSERT INTO objects VALUES (?, 'NodeDO', ?) ON CONFLICT(name) DO NOTHING", e.device_id, e.at);
  }

  /** A fresh code with an id no row holds. At most MAX_LIVE_PER_KIND minted codes of a kind are live at once. */
  async mintCode(by: DeviceId, kind: Kind): Promise<(PairCodesResponse & { link: string }) | Failure> {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      const secret = randomDigits(SECRET_DIGITS);
      const salt = newSalt();
      const hash = await pbkdf2(secret, salt);
      const ticket = randomToken();
      const ticketSha = await sha256Hex(ticket);
      const now = Date.now();
      const expires = now + config(this.env).codeTtlMs;
      const result = this.ctx.storage.transactionSync((): (PairCodesResponse & { link: string }) | Failure => {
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
        this.sql.exec("INSERT INTO pairing_codes(id, kind, salt, hash, created_by, expires_at, ticket_sha256) VALUES (?, ?, ?, ?, ?, ?, ?)", id, kind, salt, hash, by, expires, ticketSha);
        return { code: formatCode(id, secret), expires_at: iso(expires), link: `#pair=${formatCode(id, secret)}.${ticket}` };
      });
      await this.scheduleAlarm();
      return result;
    } finally {
      this.repl.commit(null);
    }
  }

  /**
   * The credential's owner, kind and permissions when it is an unrevoked token a `holder` may
   * present: a node token for `node`, a phone's, desktop's or viewer's cookie for `device`. Else
   * null. The settings row is read in the same call, so a change applies to the next request.
   */
  authenticate(credentialSha256: string, holder: "node" | "device"): { id: string; kind: Kind; permissions: Permission[] } | null {
    try {
      const row = this.one(
        `SELECT device_id, kind, last_seen FROM devices WHERE credential = ? AND credential_kind = 'token_sha256' AND revoked_at IS NULL
           AND kind IN ${holder === "node" ? "('node')" : "('device', 'viewer', 'desktop')"}`,
        credentialSha256,
      );
      if (!row) return null;
      const now = Date.now();
      if (now - Date.parse(String(row.last_seen)) > LAST_SEEN_EVERY_MS && this.repl.role() === "primary") {
        this.sql.exec("UPDATE devices SET last_seen = ? WHERE device_id = ?", iso(now), String(row.device_id));
      }
      const kind = row.kind as Kind;
      return { id: String(row.device_id), kind, permissions: kind === "node" ? [] : permissionsOf(kind, this.settings()) };
    } finally {
      this.repl.commit(null);
    }
  }

  settings(): UserSettings {
    const v = this.one("SELECT value FROM settings WHERE key = 'approvals_from_phone_only'")?.value;
    const hasPhone = !!this.one("SELECT 1 FROM devices WHERE kind = 'device' AND revoked_at IS NULL");
    return { approvals_from_phone_only: v === undefined ? DEFAULT_SETTINGS.approvals_from_phone_only && hasPhone : v === "true" };
  }

  /** `PUT /api/me/settings`. Idempotent. */
  putSettings(s: UserSettings, writeId = ulid()): UserSettings | Failure {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      this.sql.exec(
        "INSERT INTO settings(key, value) VALUES ('approvals_from_phone_only', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        String(s.approvals_from_phone_only),
      );
      return this.settings();
    } finally {
      this.repl.commit(resend("putSettings", { s, writeId }, writeId));
    }
  }

  /** `POST /api/me/revoke`: the caller ends its own credential, so a forgotten one is also dead here. Idempotent. */
  revokeSelf(device: DeviceId): { revoked: boolean } | Failure {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      this.sql.exec("UPDATE devices SET revoked_at = ? WHERE device_id = ? AND kind != 'node' AND revoked_at IS NULL", iso(), device);
      return { revoked: true };
    } finally {
      this.repl.commit(resend("revokeSelf", { device }, `revoke-self/${device}`));
    }
  }

  /**
   * Cuts a machine off (docs/REMOTE-MACHINES-PLAN.md §1.4): its token is refused, its link closes
   * and the sessions on it fail. Idempotent, so a repeat finishes what a failed call left.
   */
  async removeNode(target: NodeId): Promise<{ removed: true } | Failure> {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    // Committed before any await: another request's commit would take the row and leave the resend command behind.
    try {
      if (!this.one("SELECT 1 FROM devices WHERE device_id = ? AND kind = 'node'", target)) return fail(404, { error: "not_found" });
      if (config(this.env).cp === null && this.isHome(target)) return fail(409, { error: "not_allowed", message: "this is the machine Alethio itself runs on" });
      this.sql.exec("UPDATE devices SET revoked_at = ? WHERE device_id = ? AND kind = 'node' AND revoked_at IS NULL", iso(), target);
      this.sql.exec("INSERT OR IGNORE INTO local_meta(key, value) VALUES (?, '')", `revoke/${target}`);
    } finally {
      this.repl.commit(resend("removeNode", { target }, `remove-node/${target}`));
    }
    // Armed before the first await that can fail: once removed, the machine is no longer listed to remove again.
    await this.scheduleAlarm();
    await this.revokeLinks();
    await this.endRemoved();
    await this.scheduleAlarm();
    return { removed: true };
  }

  /** Removed machines whose NodeDO has not yet confirmed that their link is closed. */
  private unrevoked(): NodeId[] {
    return this.sql
      .exec<{ key: string }>("SELECT key FROM local_meta WHERE key LIKE 'revoke/%'")
      .toArray()
      .map((r) => r.key.slice("revoke/".length) as NodeId);
  }

  private async revokeLinks(): Promise<void> {
    for (const target of this.unrevoked()) {
      try {
        await node(this.env, target).revoke();
        this.sql.exec("DELETE FROM local_meta WHERE key = ?", `revoke/${target}`);
      } catch (e) {
        console.log(`link of removed ${target} not closed: ${e}`);
      }
    }
  }

  /** Sessions the list still shows live on a removed machine. */
  private removedLive(): { session: SessionId; node: NodeId }[] {
    return this.sql
      .exec<{ session: SessionId; node: NodeId }>(
        `SELECT s.session, s.node FROM sessions s JOIN devices d ON d.device_id = s.node
         WHERE d.kind = 'node' AND d.revoked_at IS NOT NULL AND s.state NOT IN ${TERMINAL}`,
      )
      .toArray();
  }

  private async endRemoved(): Promise<void> {
    for (const r of this.removedLive()) {
      try {
        await session(this.env, r.session).nodeRemoved(r.node);
      } catch (e) {
        console.log(`session ${r.session} on removed ${r.node} not ended: ${e}`);
      }
    }
  }

  /**
   * The phone side of pairing as the shell shows it. Sees the bootstrap codes first, so the
   * code's hour starts no later than the shell's first poll.
   */
  pairState(): PairState {
    const now = Date.now();
    if (!this.repl.writable()) {
      try {
        this.ctx.storage.transactionSync(() => this.seeBootstrap(now));
      } finally {
        this.repl.commit(null);
      }
    }
    if (this.one("SELECT 1 FROM devices WHERE kind = 'device' AND revoked_at IS NULL")) return { phone: "paired", code_expires_at: null };
    if (!this.bootstrapAlive("device")) return { phone: "locked", code_expires_at: null };
    const at = this.one("SELECT max(expires_at) AS at FROM pairing_codes WHERE kind = 'device' AND created_by = 'bootstrap' AND closed_by IS NULL AND expires_at > ?", now)?.at;
    return { phone: "unpaired", code_expires_at: at === null || at === undefined ? null : iso(Number(at)) };
  }

  /** An enrolled, unrevoked device: what a signed cookie or login ticket also needs. */
  deviceLive(device: string): boolean {
    return this.one("SELECT 1 FROM devices WHERE device_id = ? AND kind = 'device' AND revoked_at IS NULL", device) !== undefined;
  }

  /** Marks a login ticket's nonce used on this deployment; false when it already was (§1.11). */
  useLoginNonce(nonce: string, exp: number): boolean {
    if (this.one("SELECT 1 FROM login_nonces WHERE nonce = ?", nonce)) return false;
    this.sql.exec("INSERT INTO login_nonces(nonce, exp) VALUES (?, ?)", nonce, exp);
    const cur = this.alarms.at("own");
    if (cur === null || cur > exp) this.alarms.set("own", exp);
    return true;
  }

  /** A deployment of the user's set by id, with its public URL; this deployment counts too. */
  member(cp: string): { cp: string; url: string } | null {
    const self = config(this.env).cp;
    if (self && self.id === cp) return { cp, url: self.url };
    const r = this.sql.exec<{ url: string }>("SELECT url FROM deployments WHERE cp = ?", cp).toArray()[0];
    return r ? { cp, url: r.url } : null;
  }

  // ---------- GitHub sources (§1.9) ----------

  private source(snapshot: RegistrySnapshot, name: string): GithubSource | null {
    return (snapshot.items.find((i) => i.kind === "github_source" && i.name === name) as GithubSource | undefined) ?? null;
  }

  /** A fresh webhook secret for a registered source, shown once; stored only sealed under `ALETHIO_SEAL_KEY`. */
  async mintSourceSecret(name: string): Promise<{ secret: string } | Failure> {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      const key = config(this.env).sealKey;
      if (!key) return fail(409, { error: "not_allowed", message: "this deployment has no ALETHIO_SEAL_KEY" });
      if (!this.source((await registry(this.env).snapshot())!, name)) return fail(404, { error: "not_found" });
      const secret = hex(crypto.getRandomValues(new Uint8Array(32)));
      const box = await seal(key, secret);
      this.sql.exec(
        "INSERT INTO source_secrets(name, sealed, created_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET sealed = excluded.sealed, created_at = excluded.created_at",
        name,
        box.buffer.slice(box.byteOffset, box.byteOffset + box.byteLength) as ArrayBuffer,
        iso(),
      );
      return { secret };
    } finally {
      this.repl.commit(sealed("mintSourceSecret", name, { name }));
    }
  }

  /**
   * `POST /hooks/github/:source`: the signature over the raw body first, then the source's filters,
   * then the delivery id, so a replay creates nothing. Never starts a session.
   */
  async ingestWebhook(name: string, h: { event: string | null; delivery: string | null; signature: string | null }, raw: Uint8Array): Promise<WebhookOutcome | Failure> {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      const key = config(this.env).sealKey;
      const src = this.source((await registry(this.env).snapshot())!, name);
      if (!src) return fail(404, { error: "not_found" });
      const box = this.one("SELECT sealed FROM source_secrets WHERE name = ?", name)?.sealed;
      const secret = key && box ? await unseal(key, new Uint8Array(box as ArrayBuffer)) : null;
      if (!secret || !(await githubSignatureOk(secret, raw, h.signature))) return fail(401, { error: "unauthorized" });
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return fail(400, { error: "bad_request" });
      }
      const v = evaluate(src, h.event, payload);
      if ("malformed" in v) return fail(400, { error: "bad_request" });
      if ("ignored" in v) return { accepted: false, ignored: v.ignored };
      if (!h.delivery || this.one("SELECT 1 FROM work_items WHERE delivery = ?", h.delivery)) return { accepted: false, ignored: "duplicate" };
      const id = `wi_${ulid()}` as WorkItemId;
      const o = v.open;
      this.sql.exec(
        "INSERT INTO work_items(id, delivery, source, event, repo, number, title, url, author, body, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')",
        id,
        h.delivery,
        name,
        o.event,
        o.repo,
        o.number,
        o.title,
        o.url,
        o.author,
        o.body,
        iso(),
      );
      return { accepted: true, work_item: id };
    } finally {
      this.repl.commit(sealed("ingestWebhook", h.delivery ?? "", { name, h, bytes: raw.length }));
    }
  }

  listWorkItems(): WorkItem[] {
    return this.sql.exec<Row>("SELECT * FROM work_items ORDER BY created_at DESC, id DESC").toArray().map(workItemOf);
  }

  dismissWorkItem(a: { id: string }): WorkItem | Failure {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      this.sql.exec("UPDATE work_items SET state = 'dismissed' WHERE id = ?", a.id);
      const row = this.one("SELECT * FROM work_items WHERE id = ?", a.id);
      return row ? workItemOf(row) : fail(404, { error: "not_found" });
    } finally {
      this.repl.commit(resend("dismissWorkItem", a, `dismiss/${a.id}`));
    }
  }

  /** Registers a DO name in the object registry replication walks (§1.3). Idempotent; resendable. */
  registerObject(name: string, cls: ReplClass): { name: string } | Failure {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      this.sql.exec("INSERT INTO objects VALUES (?, ?, ?) ON CONFLICT(name) DO NOTHING", name, cls, iso());
      return { name };
    } finally {
      this.repl.commit(resend("registerObject", { name, cls }, name));
    }
  }

  listObjects(cls: ReplClass): string[] {
    return this.sql.exec<{ name: string }>("SELECT name FROM objects WHERE class = ? ORDER BY name", cls).toArray().map((r) => r.name);
  }

  me(device: DeviceId): MeResponse {
    const row = this.one("SELECT name, kind FROM devices WHERE device_id = ?", device);
    const kind = (row?.kind ?? "device") as DeviceKind;
    return { device, name: String(row?.name ?? ""), scope: scopeOf(kind), kind, permissions: permissionsOf(kind, this.settings()) };
  }

  /**
   * The one machine that may import and clone whole repos: the first enrolled, then whichever
   * enrolls first after it was removed. Never one that was already there.
   */
  isHome(node: NodeId): boolean {
    type Row = { device_id: string; created_at: string; revoked_at: string | null };
    let home: Row | undefined;
    for (const d of this.sql.exec<Row>("SELECT device_id, created_at, revoked_at FROM devices WHERE kind = 'node' ORDER BY device_id").toArray()) {
      if (!home || (home.revoked_at && home.revoked_at <= d.created_at)) home = d;
    }
    return home?.device_id === node && !home.revoked_at;
  }

  listNodes(): { node: NodeId; name: string; last_seen: string }[] {
    return this.sql
      .exec<{ device_id: string; name: string; last_seen: string }>(
        "SELECT device_id, name, last_seen FROM devices WHERE kind = 'node' AND revoked_at IS NULL ORDER BY created_at",
      )
      .toArray()
      .map((r) => ({ node: r.device_id as NodeId, name: r.name, last_seen: r.last_seen }));
  }

  /** A node's hello (§1.6): what it runs and which deployment it is linked to. Derived state, re-learnt from the next hello. */
  nodeHello(node: NodeId, caps: NodeCapabilities, cp: CpId | null): void {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      const name = this.one("SELECT name FROM devices WHERE device_id = ?", node)?.name ?? null;
      this.sql.exec(
        `INSERT INTO nodes(node, name, caps, cp, online, last_seen) VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT(node) DO UPDATE SET name = excluded.name, caps = excluded.caps, cp = excluded.cp, online = 1, last_seen = excluded.last_seen`,
        node,
        name,
        JSON.stringify(caps),
        cp,
        iso(),
      );
    } finally {
      this.repl.commit(null);
    }
  }

  /** The node's current link closed. */
  nodeGone(node: NodeId): void {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      this.sql.exec("UPDATE nodes SET online = 0, last_seen = ? WHERE node = ?", iso(), node);
    } finally {
      this.repl.commit(null);
    }
  }

  /**
   * Every enrolled node as placement sees it. Capabilities come from the projection, so an offline
   * node keeps them; liveness comes from each node's NodeDO on this deployment, the only place a
   * silent link is noticed (M1 `ALETHIO_LIVENESS_MS`).
   */
  async placementNodes(): Promise<(NodeRow & { cp: CpId | null })[]> {
    const rows = this.sql
      .exec<{ node: NodeId; name: string; caps: string | null; cp: string | null; live: number }>(
        `SELECT d.device_id AS node, d.name AS name, n.caps AS caps, n.cp AS cp,
           (SELECT count(*) FROM sessions s WHERE s.node = d.device_id AND s.state NOT IN ${TERMINAL}) AS live
         FROM devices d LEFT JOIN nodes n ON n.node = d.device_id
         WHERE d.kind = 'node' AND d.revoked_at IS NULL ORDER BY d.created_at`,
      )
      .toArray();
    return Promise.all(
      rows.map(async (r) => {
        const s = await node(this.env, r.node).status();
        const caps = r.caps ? (JSON.parse(r.caps) as NodeCapabilities) : s.capabilities;
        return { node: r.node, name: r.name, caps, online: s.online, last_seen: s.last_seen ?? this.lastSeen(r.node), live_sessions: Number(r.live), cp: (r.cp as CpId | null) ?? null };
      }),
    );
  }

  private lastSeen(n: NodeId): string | null {
    return (this.one("SELECT coalesce(n.last_seen, d.last_seen) AS t FROM devices d LEFT JOIN nodes n ON n.node = d.device_id WHERE d.device_id = ?", n)?.t as string | null) ?? null;
  }

  /**
   * The phone's `SetLogin` (docs/M5.2-PLAN.md §1.4): the node's own answer, or why it did not come.
   * Not a replicated write: it changes nothing here, and the node's socket is on this deployment or not.
   */
  async setLogin(target: NodeId, req: SetLoginRequest): Promise<SetLoginOutcome | Failure> {
    if (!this.one("SELECT 1 FROM devices WHERE device_id = ? AND kind = 'node' AND revoked_at IS NULL", target)) return fail(404, { error: "not_found" });
    return node(this.env, target).setLogin(req);
  }

  /** `GET /api/nodes`: each node with its capabilities, deployment and live agents. */
  async nodeViews(): Promise<NodeView[]> {
    const nodes = await this.placementNodes();
    const live = this.sql
      .exec<{ session: SessionId; node: NodeId; state: SessionState; tree: string | null }>(`SELECT session, node, state, tree FROM sessions WHERE state NOT IN ${TERMINAL} ORDER BY created_at`)
      .toArray();
    return nodes.map((n) => ({
      node: n.node,
      name: n.name,
      ...(this.isHome(n.node) ? { home: true } : {}),
      online: n.online,
      last_seen: n.last_seen ?? "",
      capabilities: n.caps ?? { os: "", harnesses: [], gateway: { models: [] } },
      cp: n.cp,
      live_sessions: n.live_sessions,
      max_live_sessions: n.caps?.max_live_sessions ?? null,
      agents: live
        .filter((s) => s.node === n.node)
        .map((s) => {
          const tree = s.tree ? (JSON.parse(s.tree) as TreeRef) : null;
          return { session: s.session, name: tree?.name ?? null, root: tree?.root ?? null, state: s.state };
        }),
    }));
  }

  async createSession(device: DeviceId, req: CreateSessionRequest & { effort: Effort | null }, o: CreateOptions = {}): Promise<{ session: SessionId } | Failure> {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      let flight = this.creating.get(req.client_request_id);
      if (!flight) {
        flight = this.createOnce(device, req, o).finally(() => this.creating.delete(req.client_request_id));
        this.creating.set(req.client_request_id, flight);
      }
      return await flight;
    } finally {
      this.repl.commit(resend("createSession", { device, req, o }, req.client_request_id));
    }
  }

  /** One create per `client_request_id`: a concurrent duplicate waits on this (carry-over e). */
  private async createOnce(device: DeviceId, req: CreateSessionRequest & { effort: Effort | null }, o: CreateOptions): Promise<{ session: SessionId } | Failure> {
    const existing = this.one("SELECT session, init_done, request, tree FROM create_requests WHERE client_request_id = ?", req.client_request_id);
    if (existing) {
      if (!existing.init_done) await this.initSession(JSON.parse(String(existing.request)) as InitArgs, existing.tree ? (JSON.parse(String(existing.tree)) as TreeInit) : null);
      return { session: existing.session as SessionId };
    }
    if (req.repo.provider === "session_fork" || req.repo.provider === "session_share") return fail(400, { error: "bad_request" });
    const bound = "node" in req.repo ? req.repo.node : null;
    if (req.node !== null && bound !== null && req.node !== bound) return fail(400, { error: "bad_request" });
    const pinned = req.node ?? bound;
    if (pinned !== null && !this.one("SELECT 1 FROM devices WHERE device_id = ? AND kind = 'node' AND revoked_at IS NULL", pinned)) return fail(400, { error: "bad_request" });
    const conversation = req.conversation === true;
    // A person paces a conversation's turns, so it may take the ceiling; its wall time still bounds a forgotten one.
    const requestedLimits = req.limits ?? (conversation ? { ...DEFAULT_LIMITS, max_turns: LIMITS_MAX.max_turns } : DEFAULT_LIMITS);
    const problem = limitsProblem(requestedLimits);
    if (problem) return fail(400, { error: "bad_limits", message: problem });
    const floor = req.approval_floor ?? "escalation";
    if (!enforces(req.harness, floor)) return fail(409, { error: "floor_unenforceable" });
    const login = loginOf(req.source);
    const apiHelpers = req.api_helpers?.kind === "enabled" ? req.api_helpers : null;
    if (apiHelpers && (!login || o.origin === "a2a")) return fail(400, { error: "bad_limits", message: "API helper authorization belongs to a human subscription task" });
    if (apiHelpers && (requestedLimits.budget.nanousd === null || !Number.isSafeInteger(apiHelpers.max_helper_nanousd) || apiHelpers.max_helper_nanousd < 1 || apiHelpers.max_helper_nanousd > requestedLimits.budget.nanousd)) return fail(400, { error: "bad_limits", message: "Set a finite positive API allowance and a helper limit within it" });
    const limits = login && !apiHelpers ? { ...requestedLimits, budget: { ...requestedLimits.budget, nanousd: null } } : requestedLimits;
    if (login && forbiddenByPolicy(login, req.harness, config(this.env).loginsOff)) return fail(409, { error: "login_unavailable", provider: login.provider, why: "forbidden_by_policy" });
    const need: Need = { harness: req.harness, model: req.model, provider: PROVIDER_OF[req.repo.provider], pinned, spawner: null, allowed: req.nodes ?? "any", exclude: [], agents: conversation, ...(req.source ? { source: req.source } : {}) };
    const nodes = await this.placementNodes();
    const placed = place(need, nodes);
    const why = login && !placed.ok ? firstRefusal(loginCandidates(need, nodes), req.harness, login, req.model) : null;
    if (login && why) return fail(409, { error: "login_unavailable", provider: login.provider, why });
    if (!placed.ok) return placed.error === "not_allowed" ? fail(409, { error: "not_allowed", message: refusal(placed) }) : fail(409, { error: "no_capable_node" });
    const at = placed.node;
    const snapshot = (await registry(this.env).snapshot())!;
    const now = Date.now();
    const id = `session:${ulid(now)}` as SessionId;
    const tree: TreeInit = {
      root: id,
      node: at,
      harness: req.harness,
      model: req.model,
      effort: req.effort,
      limits,
      floor,
      registry: snapshot,
      origin: o.origin ?? "human",
      endpoint: o.endpoint ?? null,
      servers: o.servers ?? ["agents", "board", "topic", "a2a"],
      device,
      context_window: null,
      repo: req.repo,
      nodes: req.nodes ?? [at],
      on_offline: req.on_offline ?? "wait",
      move_after_ms: req.move_after_ms ?? DEFAULT_MOVE_AFTER_MS,
      conversation,
      ...(req.source ? { source: req.source } : {}),
      ...(apiHelpers ? { api_helpers: apiHelpers } : {}),
    };
    const args: InitArgs = {
      session: id,
      node: at,
      harness: req.harness,
      model: req.model,
      effort: req.effort,
      registry: snapshot,
      repo: req.repo,
      prompt: req.prompt,
      device,
      created_at: iso(now),
      tree: { root: id, parent: null, name: "root" as AgentName, depth: 0, origin: tree.origin },
      agent: SwarmDO.rootSetup(tree, o.deny ?? [], o.role ?? null, o.profile ?? null),
      ...(o.prompt_origin ? { prompt_origin: o.prompt_origin } : {}),
      ...(req.node === null ? { placement: { node: at, previous: null, reason: placed.reason, need: needOf(need), candidates: placed.candidates } } : {}),
      on_offline: req.on_offline ?? "wait",
      move_after_ms: req.move_after_ms ?? DEFAULT_MOVE_AFTER_MS,
      allowed: req.nodes ?? [at],
      ...(conversation ? { conversation: { max_turns: limits.max_turns, wall_ms: limits.budget.wall_ms! } } : {}),
      ...(req.source ? { source: req.source } : {}),
    };
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO create_requests(client_request_id, session, init_done, request, tree) VALUES (?, ?, 0, ?, ?)", req.client_request_id, args.session, JSON.stringify(args), JSON.stringify(tree));
      this.sql.exec("INSERT INTO objects VALUES (?, 'SessionDO', ?)", args.session, args.created_at);
      const rootId = args.session.slice("session:".length);
      this.sql.exec("INSERT INTO objects VALUES (?, 'SwarmDO', ?) ON CONFLICT(name) DO NOTHING", `swarm:${rootId}`, args.created_at);
      this.sql.exec("INSERT INTO objects VALUES (?, 'TaskBoardDO', ?) ON CONFLICT(name) DO NOTHING", `board:${rootId}`, args.created_at);
      if (o.endpoint) {
        this.sql.exec("INSERT INTO a2a_tasks VALUES (?, ?, 0, ?)", args.session, o.endpoint, iso(now));
        this.writeSummary(queuedSummary(args));
      }
    });
    await this.initSession(args, tree);
    return { session: args.session };
  }

  // ---------- inbound A2A (M3 §8.7) ----------

  /** A fresh endpoint token, shown once: `a2a_` and 32 random bytes. Only its SHA-256 is kept. */
  async mintA2aToken(endpoint: string): Promise<{ token: string }> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      const token = `a2a_${randomToken()}`;
      this.sql.exec("INSERT INTO a2a_tokens VALUES (?, ?, ?, NULL)", await sha256Hex(token), endpoint, iso());
      return { token };
    } finally {
      this.repl.commit(sealed("mintA2aToken", endpoint, { endpoint }));
    }
  }

  revokeA2aTokens(endpoint: string, writeId = ulid()): { revoked: number } {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      const n = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM a2a_tokens WHERE endpoint = ? AND revoked_at IS NULL", endpoint).one().n;
      this.sql.exec("UPDATE a2a_tokens SET revoked_at = ? WHERE endpoint = ? AND revoked_at IS NULL", iso(), endpoint);
      return { revoked: n };
    } finally {
      this.repl.commit(resend("revokeA2aTokens", { endpoint, writeId }, writeId));
    }
  }

  a2aAuthorized(endpoint: string, sha: string): boolean {
    return this.sql.exec("SELECT 1 FROM a2a_tokens WHERE sha256 = ? AND endpoint = ? AND revoked_at IS NULL", sha, endpoint).toArray().length > 0;
  }

  /** At most `perMinute` sends per token; counts this one when allowed. */
  a2aSendAllowed(sha: string, perMinute: number): boolean {
    const now = Date.now();
    this.sql.exec("DELETE FROM a2a_sends WHERE at < ?", now - 60_000);
    const n = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM a2a_sends WHERE sha256 = ?", sha).one().n;
    if (n >= perMinute) return false;
    this.sql.exec("INSERT INTO a2a_sends VALUES (?, ?)", sha, now);
    return true;
  }

  a2aLiveTrees(endpoint: string): number {
    return this.sql.exec<{ n: number }>(
      `SELECT count(*) AS n FROM a2a_tasks t JOIN sessions s ON s.session = t.session WHERE t.endpoint = ? AND t.rejected = 0 AND s.state NOT IN ${TERMINAL}`,
      endpoint,
    ).one().n;
  }

  a2aTask(endpoint: string, s: SessionId): { rejected: boolean } | null {
    const r = this.one("SELECT rejected FROM a2a_tasks WHERE session = ? AND endpoint = ?", s, endpoint);
    return r ? { rejected: Number(r.rejected) === 1 } : null;
  }

  /** A root session for one inbound message, or a failed session holding its rejection. */
  async a2aCreate(o: {
    endpoint: Extract<RegistryItem, { kind: "a2a_endpoint" }>;
    profile: Extract<RegistryItem, { kind: "profile" }>;
    text: string;
    prompt: string;
    verdict: { verdict: string; checks: unknown[] };
    from: { kind: "a2a_client"; endpoint: string };
    limits: TreeLimits;
    message_id: string;
  }): Promise<{ session: SessionId; rejected: boolean } | { error: string }> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      const e = o.endpoint;
      const repo = { provider: "node_local" as const, node: e.node, name: `a2a-${e.name}` };
      const message = { message_id: o.message_id, role: "user", parts: [{ kind: "text", text: o.text }], context_id: null, task_id: null, metadata: { kind: "request", causation: null, ttl_s: null } };
      const validation = { validator: "communication", subject: { message: o.message_id }, verdict: o.verdict.verdict, round: null, checks: o.verdict.checks };
      if (o.verdict.verdict === "reject") {
        const now = Date.now();
        const id = `session:${ulid(now)}` as SessionId;
        const args: InitArgs = {
          session: id,
          node: e.node,
          harness: o.profile.harness!,
          model: o.profile.model!,
          effort: o.profile.effort,
          repo,
          prompt: "",
          device: NO_DEVICE,
          created_at: iso(now),
          rejected: [
            { rest: "a2a/in", type: "agent_message", payload: { direction: "in", from: o.from, to: "agent:root", message: { ...message, context_id: id, task_id: id }, call_id: null, delivered_to: [], label: null } },
            { rest: "a2a/validation", type: "validation", payload: validation },
          ],
        };
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("INSERT INTO objects VALUES (?, 'SessionDO', ?)", id, args.created_at);
          this.sql.exec("INSERT INTO a2a_tasks VALUES (?, ?, 1, ?)", id, e.name, iso(now));
          this.writeSummary(queuedSummary(args));
        });
        this.writeSummary(await session(this.env, id).init(args));
        return { session: id, rejected: true };
      }
      const created = await this.createSession(
        NO_DEVICE,
        { client_request_id: o.message_id, prompt: o.prompt, node: e.node, harness: o.profile.harness!, model: o.profile.model!, repo, effort: o.profile.effort, limits: o.limits, approval_floor: e.approval_floor ?? "per_tool", nodes: null, on_offline: null, move_after_ms: null, conversation: null, source: null },
        {
          origin: "a2a",
          endpoint: e.name,
          servers: (e.allow_tools as string[]).filter((t): t is "agents" | "board" | "topic" | "a2a" => ["agents", "board", "topic", "a2a"].includes(t)),
          deny: o.profile.tool_rules,
          role: o.profile.role,
          profile: o.profile.name,
          prompt_origin: { kind: "a2a", endpoint: e.name },
        },
      );
      if ("error" in created) return { error: `cannot start: ${created.error.error}` };
      await session(this.env, created.session).appendCp([
        { rest: "a2a/in", type: "agent_message", payload: { direction: "in", from: o.from, to: "agent:root", message: { ...message, context_id: created.session, task_id: created.session }, call_id: null, delivered_to: [], label: o.verdict.verdict === "flag" ? "flagged" : null } },
        { rest: "a2a/validation", type: "validation", payload: validation },
      ]);
      return { session: created.session, rejected: false };
    } finally {
      this.repl.commit(resend("a2aCreate", o, o.message_id));
    }
  }

  /** A session SwarmDO spawned. Idempotent: SwarmDO's outbox may deliver it more than once. */
  async createChild(args: InitArgs): Promise<void> {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      this.sql.exec("INSERT OR IGNORE INTO objects VALUES (?, 'SessionDO', ?)", args.session, args.created_at);
      const summary = await session(this.env, args.session).init(args);
      this.upsertSummary(summary);
    } finally {
      this.repl.commit(resend("createChild", args, args.session));
    }
  }

  private async initSession(args: InitArgs, tree: TreeInit | null = null): Promise<void> {
    try {
      if (tree) await swarm(this.env, tree.root).init(tree);
      const summary = await session(this.env, args.session).init(args);
      this.sql.exec("UPDATE create_requests SET init_done = 1 WHERE session = ?", args.session);
      this.upsertSummary(summary);
    } catch (e) {
      this.alarms.set("own", Date.now() + INIT_RETRY_MS);
      throw e;
    }
  }

  /** Idempotent; a summary older than the stored one is ignored. */
  upsertSummary(s: SessionSummary): void {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      this.writeSummary(s);
    } finally {
      this.repl.commit(null);
    }
  }

  private writeSummary(s: SessionSummary): void {
    const cur = this.one("SELECT last_seq FROM sessions WHERE session = ?", s.session);
    if (cur && Number(cur.last_seq) > s.last_seq) return;
    this.sql.exec(
      `INSERT INTO sessions(session, title, state, node, harness, model, created_at, updated_at, last_seq, pending_approvals,
         effort, registry_version, spend_nanousd, tree, conversation, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session) DO UPDATE SET title = excluded.title, state = excluded.state, node = excluded.node, harness = excluded.harness,
         model = excluded.model, created_at = excluded.created_at, updated_at = excluded.updated_at, last_seq = excluded.last_seq,
         pending_approvals = excluded.pending_approvals, effort = excluded.effort, registry_version = excluded.registry_version,
         spend_nanousd = excluded.spend_nanousd, tree = excluded.tree, conversation = excluded.conversation, source = excluded.source`,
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
      s.tree ? JSON.stringify(s.tree) : null,
      s.conversation ? JSON.stringify(s.conversation) : null,
      s.source ? JSON.stringify(s.source) : null,
    );
    // A create, spawn or move that chose the machine just before its removal: the alarm ends it.
    if (this.one("SELECT 1 FROM devices WHERE device_id = ? AND kind = 'node' AND revoked_at IS NOT NULL", s.node)) void this.scheduleAlarm();
  }

  listSessions(): SessionSummary[] {
    return this.sql
      .exec("SELECT * FROM sessions ORDER BY created_at DESC, session DESC")
      .toArray()
      .map((r) => {
        const { tree, conversation, source, ...rest } = r;
        return {
          ...rest,
          last_seq: Number(r.last_seq),
          pending_approvals: Number(r.pending_approvals),
          registry_version: Number(r.registry_version),
          spend_nanousd: Number(r.spend_nanousd),
          ...(tree ? { tree: JSON.parse(String(tree)) } : {}),
          ...(conversation ? { conversation: JSON.parse(String(conversation)) } : {}),
          source: source ? JSON.parse(String(source)) : null,
        } as unknown as SessionSummary;
      });
  }

  nodeSessions(node: NodeId): SessionId[] {
    return this.sql
      .exec<{ session: SessionId }>(`SELECT session FROM sessions WHERE node = ? AND state NOT IN ${TERMINAL}`, node)
      .toArray()
      .map((r) => r.session);
  }

  private async scheduleAlarm(): Promise<void> {
    const pendingInit = this.one("SELECT 1 FROM create_requests WHERE init_done = 0");
    const codes = this.one("SELECT min(expires_at) AS at FROM pairing_codes WHERE created_by != 'bootstrap'")?.at;
    const nonces = this.one("SELECT min(exp) AS at FROM login_nonces")?.at;
    const nextExpiry = codes === null || codes === undefined ? nonces : nonces === null || nonces === undefined ? codes : Math.min(Number(codes), Number(nonces));
    const want = Math.min(pendingInit || this.unrevoked().length || this.removedLive().length ? Date.now() + INIT_RETRY_MS : Infinity, nextExpiry === null || nextExpiry === undefined ? Infinity : Number(nextExpiry));
    if (want === Infinity) return;
    const current = this.alarms.at("own");
    if (current === null || current > want) this.alarms.set("own", want);
  }

  /** The deployment's role for the user's object set (§1.2); the route table's read-only check reads it. */
  replRole(): RoleName {
    return this.repl.role();
  }

  async alarm(): Promise<void> {
    for (const key of this.alarms.due(Date.now())) await (key === "own" ? this.ownAlarm() : this.repl.onAlarm());
  }

  private async ownAlarm(): Promise<void> {
    try {
      this.sql.exec("DELETE FROM pairing_codes WHERE created_by != 'bootstrap' AND (expires_at <= ? OR closed_by IS NOT NULL)", Date.now());
      this.sql.exec("DELETE FROM login_nonces WHERE exp <= ?", Date.now());
      const pending = this.sql.exec<{ request: string; tree: string | null }>("SELECT request, tree FROM create_requests WHERE init_done = 0").toArray();
      for (const row of pending) {
        try {
          await this.initSession(JSON.parse(row.request) as InitArgs, row.tree ? (JSON.parse(row.tree) as TreeInit) : null);
        } catch {
          // initSession re-armed the alarm.
        }
      }
      await this.revokeLinks();
      await this.endRemoved();
      await this.scheduleAlarm();
    } finally {
      this.repl.commit(null);
    }
  }
}
