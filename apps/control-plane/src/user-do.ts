import type {
  AgentName,
  RegistryItem,
  TreeLimits,
  CreateSessionRequest,
  DeviceId,
  MeResponse,
  NodeId,
  PairCodesResponse,
  PairKind,
  SessionId,
  Effort,
  SessionSummary,
} from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import { config, registry, session, swarm, type Env } from "./env.ts";
import { DEFAULT_LIMITS, enforces, limitsProblem } from "./limits.ts";
import { SwarmDO, type TreeInit } from "./swarm-do.ts";
import type { InitArgs } from "./session-do.ts";
import { formatCode, Gate, GateRefused, HASH_GAP_MS, ID_DIGITS, isLive, MAX_LIVE_PER_KIND, newSalt, parseCode, pbkdf2, randomDigits, SECRET_DIGITS, verify, type CodeRow, type Source } from "./pairing.ts";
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
  ["UPDATE pairing_codes SET closed_by = NULL WHERE closed_by = 'burned'", "ALTER TABLE pairing_codes DROP COLUMN failures"],
  ["ALTER TABLE sessions ADD COLUMN tree TEXT", "ALTER TABLE create_requests ADD COLUMN tree TEXT"],
  [
    "CREATE TABLE a2a_tokens(sha256 TEXT PRIMARY KEY, endpoint TEXT, created_at TEXT, revoked_at TEXT)",
    "CREATE TABLE a2a_tasks(session TEXT PRIMARY KEY, endpoint TEXT, rejected INTEGER, created_at TEXT)",
    "CREATE TABLE a2a_sends(sha256 TEXT, at INTEGER)",
  ],
];

/** Stands in for the device of sessions no device started (inbound A2A); never authenticated. */
const NO_DEVICE = "device:00000000000000000000000000" as DeviceId;

const TERMINAL = "('done','failed','cancelled')";
const LAST_SEEN_EVERY_MS = 60_000;
const INIT_RETRY_MS = 1_000;

export type ClaimResult = { ok: true; kind: PairKind; id: string; token: string } | ({ ok: false } & Failure);

type Row = Record<string, SqlValue>;

/** The single user's registry: credentials, pairing codes, session list and object names. */
export class UserDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private meta: Meta;
  private gate = new Gate(pbkdf2, HASH_GAP_MS);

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
    return r && ({ ...r, expires_at: Number(r.expires_at) } as unknown as CodeRow);
  }

  /**
   * One claim costs at most one PBKDF2, run outside the transaction behind the hash gate; the
   * transaction then re-reads the row, so a code claimed meanwhile is not claimed twice.
   */
  async claim(code: string, kind: PairKind, name: string, source: Source = "unknown"): Promise<ClaimResult> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => this.seeBootstrap(now));
    const id = parseCode(code)?.id ?? "";
    let verdict;
    try {
      verdict = await verify((x) => this.code(x), (secret, salt) => this.gate.run(source, id, secret, salt), code, kind, now, (k) => this.bootstrapAlive(k));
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

  async createSession(device: DeviceId, req: CreateSessionRequest & { effort: Effort | null }, o: { origin?: "human" | "a2a"; endpoint?: TreeInit["endpoint"]; servers?: TreeInit["servers"]; deny?: TreeInit extends never ? never : import("@alethio/protocol").ToolRule[]; role?: string | null; profile?: string | null; prompt_origin?: InitArgs["prompt_origin"] } = {}): Promise<{ session: SessionId } | Failure> {
    const existing = this.one("SELECT session, init_done, request, tree FROM create_requests WHERE client_request_id = ?", req.client_request_id);
    if (existing) {
      if (!existing.init_done) await this.initSession(JSON.parse(String(existing.request)) as InitArgs, existing.tree ? (JSON.parse(String(existing.tree)) as TreeInit) : null);
      return { session: existing.session as SessionId };
    }
    const nodeOk = this.one("SELECT 1 FROM devices WHERE device_id = ? AND kind = 'node' AND revoked_at IS NULL", req.node);
    if (!nodeOk || req.repo.provider !== "node_local" || req.repo.node !== req.node) return fail(400, { error: "bad_request" });
    const limits = req.limits ?? DEFAULT_LIMITS;
    const problem = limitsProblem(limits);
    if (problem) return fail(400, { error: "bad_limits", message: problem });
    const floor = req.approval_floor ?? "escalation";
    if (!enforces(req.harness, floor)) return fail(409, { error: "floor_unenforceable" });
    const snapshot = (await registry(this.env).snapshot())!;
    const now = Date.now();
    const id = `session:${ulid(now)}` as SessionId;
    const tree: TreeInit = {
      root: id,
      node: req.node,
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
    };
    const args: InitArgs = {
      session: id,
      node: req.node,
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
    };
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO create_requests(client_request_id, session, init_done, request, tree) VALUES (?, ?, 0, ?, ?)", req.client_request_id, args.session, JSON.stringify(args), JSON.stringify(tree));
      this.sql.exec("INSERT INTO objects VALUES (?, 'SessionDO', ?)", args.session, args.created_at);
    });
    await this.initSession(args, tree);
    return { session: args.session };
  }

  // ---------- inbound A2A (M3 §8.7) ----------

  /** A fresh endpoint token, shown once: `a2a_` and 32 random bytes. Only its SHA-256 is kept. */
  async mintA2aToken(endpoint: string): Promise<{ token: string }> {
    const token = `a2a_${randomToken()}`;
    this.sql.exec("INSERT INTO a2a_tokens VALUES (?, ?, ?, NULL)", await sha256Hex(token), endpoint, iso());
    return { token };
  }

  revokeA2aTokens(endpoint: string): { revoked: number } {
    const n = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM a2a_tokens WHERE endpoint = ? AND revoked_at IS NULL", endpoint).one().n;
    this.sql.exec("UPDATE a2a_tokens SET revoked_at = ? WHERE endpoint = ? AND revoked_at IS NULL", iso(), endpoint);
    return { revoked: n };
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
      this.sql.exec("INSERT INTO objects VALUES (?, 'SessionDO', ?)", id, args.created_at);
      this.upsertSummary(await session(this.env, id).init(args));
      this.sql.exec("INSERT INTO a2a_tasks VALUES (?, ?, 1, ?)", id, e.name, iso());
      return { session: id, rejected: true };
    }
    const created = await this.createSession(
      NO_DEVICE,
      { client_request_id: o.message_id, prompt: o.prompt, node: e.node, harness: o.profile.harness!, model: o.profile.model!, repo, effort: o.profile.effort, limits: o.limits, approval_floor: e.approval_floor ?? "per_tool" },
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
    this.sql.exec("INSERT INTO a2a_tasks VALUES (?, ?, 0, ?)", created.session, e.name, iso());
    await session(this.env, created.session).appendCp([
      { rest: "a2a/in", type: "agent_message", payload: { direction: "in", from: o.from, to: "agent:root", message: { ...message, context_id: created.session, task_id: created.session }, call_id: null, delivered_to: [], label: o.verdict.verdict === "flag" ? "flagged" : null } },
      { rest: "a2a/validation", type: "validation", payload: validation },
    ]);
    return { session: created.session, rejected: false };
  }

  /** A session SwarmDO spawned. Idempotent: SwarmDO's outbox may deliver it more than once. */
  async createChild(args: InitArgs): Promise<void> {
    this.sql.exec("INSERT OR IGNORE INTO objects VALUES (?, 'SessionDO', ?)", args.session, args.created_at);
    const summary = await session(this.env, args.session).init(args);
    this.upsertSummary(summary);
  }

  private async initSession(args: InitArgs, tree: TreeInit | null = null): Promise<void> {
    try {
      if (tree) await swarm(this.env, tree.root).init(tree);
      const summary = await session(this.env, args.session).init(args);
      this.sql.exec("UPDATE create_requests SET init_done = 1 WHERE session = ?", args.session);
      this.upsertSummary(summary);
    } catch (e) {
      await this.ctx.storage.setAlarm(Date.now() + INIT_RETRY_MS);
      throw e;
    }
  }

  /** Idempotent; a summary older than the stored one is ignored. */
  upsertSummary(s: SessionSummary): void {
    const cur = this.one("SELECT last_seq FROM sessions WHERE session = ?", s.session);
    if (cur && Number(cur.last_seq) > s.last_seq) return;
    this.sql.exec(
      `INSERT OR REPLACE INTO sessions(session, title, state, node, harness, model, created_at, updated_at, last_seq, pending_approvals,
         effort, registry_version, spend_nanousd, tree) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    );
  }

  listSessions(): SessionSummary[] {
    return this.sql
      .exec("SELECT * FROM sessions ORDER BY created_at DESC, session DESC")
      .toArray()
      .map((r) => {
        const { tree, ...rest } = r;
        return {
          ...rest,
          last_seq: Number(r.last_seq),
          pending_approvals: Number(r.pending_approvals),
          registry_version: Number(r.registry_version),
          spend_nanousd: Number(r.spend_nanousd),
          ...(tree ? { tree: JSON.parse(String(tree)) } : {}),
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
    const nextExpiry = this.one("SELECT min(expires_at) AS at FROM pairing_codes WHERE created_by != 'bootstrap'")?.at;
    const want = Math.min(pendingInit ? Date.now() + INIT_RETRY_MS : Infinity, nextExpiry === null || nextExpiry === undefined ? Infinity : Number(nextExpiry));
    if (want === Infinity) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > want) await this.ctx.storage.setAlarm(want);
  }

  async alarm(): Promise<void> {
    this.sql.exec("DELETE FROM pairing_codes WHERE created_by != 'bootstrap' AND (expires_at <= ? OR closed_by IS NOT NULL)", Date.now());
    const pending = this.sql.exec<{ request: string; tree: string | null }>("SELECT request, tree FROM create_requests WHERE init_done = 0").toArray();
    for (const row of pending) {
      try {
        await this.initSession(JSON.parse(row.request) as InitArgs, row.tree ? (JSON.parse(row.tree) as TreeInit) : null);
      } catch {
        // initSession re-armed the alarm.
      }
    }
    await this.scheduleAlarm();
  }
}
