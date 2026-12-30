// RepoDO `repo:default:<repo>` (docs/M4-PLAN.md §1.8): the repo remote. It speaks git's smart HTTP
// v0 behind the Worker's /git route (which authenticates the node and names the pusher), indexes
// each push itself (P0 row 14: a Worker request gets 10 ms of CPU on this account, a DO request 30 s),
// and stores the pack and moves the refs in one transaction, so a push that moves no ref stores
// nothing. Its tables are replicated like every other class's.
import type { Job, MirrorSettings, NodeId, RepoPutResponse, RepoRefTip } from "@alethio/protocol";
import { DurableObject } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { node, user, type Env } from "./env.ts";
import { CHUNK_GRACE_MS, compactOnce, dropCovered, due, nextDrop } from "./git/compact.ts";
import { indexPack, LIMITS, PackRejected, packOver, type PackIndex } from "./git/indexer.ts";
import { readLimited, ZERO } from "./git/pktline.ts";
import { classify, commandsOf, conflict, COMMANDS_MAX_BYTES, parseRequest, PUSHER, RECEIVE_CAPS, refuse, reportStatus, type Command, type Outcome } from "./git/receive.ts";
import { knownHaves, planFetch } from "./git/plan.ts";
import { advertisement, parseUpload, uploadResponse } from "./git/upload.ts";
import { MIRROR_URL, OPEN, REASSIGN_MS, type MirrorJob, type MirrorState } from "./git/mirror.ts";
import { isAncestor, putCommits, putPack } from "./git/store.ts";
import { Alarms, ReadOnlyError, Repl, UNKNOWN_OUTCOME, migrateReplicated, resend, sealed } from "./repl/hooks.ts";
import { fail, iso, json, ulid, type Failure } from "./util.ts";

const SCHEMA = [
  [
    "CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)",
    "CREATE TABLE packs(id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, objects INTEGER NOT NULL, level INTEGER NOT NULL, created_at TEXT NOT NULL, covered_by TEXT, covered_at TEXT)",
    "CREATE TABLE pack_chunks(pack TEXT, n INTEGER, data BLOB, PRIMARY KEY (pack, n))",
    "CREATE TABLE pack_index(pack TEXT, n INTEGER, data BLOB, PRIMARY KEY (pack, n))",
    "CREATE TABLE refs(name TEXT PRIMARY KEY, tip TEXT NOT NULL, version INTEGER NOT NULL)",
    "CREATE TABLE ref_versions(id INTEGER PRIMARY KEY, ref TEXT NOT NULL, old TEXT NOT NULL, new TEXT NOT NULL, pack TEXT, pusher TEXT NOT NULL, at TEXT NOT NULL)",
    "CREATE INDEX ref_versions_new ON ref_versions(new)",
    "CREATE INDEX ref_versions_ref ON ref_versions(ref)",
    "CREATE TABLE version_deps(version INTEGER, dep INTEGER, PRIMARY KEY (version, dep))",
    "CREATE TABLE commits(sha TEXT PRIMARY KEY, pack TEXT NOT NULL)",
    "CREATE TABLE commit_parents(sha TEXT, n INTEGER, parent TEXT, PRIMARY KEY (sha, n))",
    "CREATE INDEX commit_parents_parent ON commit_parents(parent)",
    "CREATE TABLE mirror_jobs(id INTEGER PRIMARY KEY, ref TEXT NOT NULL, commit_sha TEXT NOT NULL, url TEXT NOT NULL, node TEXT, state TEXT NOT NULL, at TEXT NOT NULL)",
  ],
];

const DEFAULT_TRUNK = "main";
/** How long after a push the alarm looks for packs to compact: a burst of pushes compacts once. */
const COMPACT_DELAY_MS = 1000;
const REGISTER_RETRY_MS = 5000;
/** Wants and haves of one negotiation round: about 80 000 lines. */
const UPLOAD_MAX_BYTES = 4 << 20;
const GIT_OPS = /^\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const RESULT = { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" };

/** What `GET /api/repos` shows of one repo: the `PUT` answer plus the mirror and its last job. */
export interface RepoView extends RepoPutResponse {
  mirror: (MirrorSettings & { state: MirrorState | null; commit: string | null }) | null;
}

/** A push the remote indexed: its bytes and what the indexer found in them. */
export interface PushedPack {
  bytes: Uint8Array;
  index: PackIndex;
}

/** Thrown inside the CAS transaction when no command lands, so the pack is not stored. */
class NothingLanded extends Error {
  readonly outcomes: Outcome[];
  constructor(outcomes: Outcome[]) {
    super("nothing landed");
    this.outcomes = outcomes;
  }
}

const sqlList = (xs: readonly string[]) => `(${xs.map((x) => `'${x}'`).join(", ")})`;

/** A push's idempotency key: its pack, or for a push of deletions only, a hash of its commands. */
const pushKey = (commands: Command[], pack: PushedPack | null) => pack?.index.id ?? `delete:${createHash("sha256").update(JSON.stringify(commands)).digest("hex")}`;

export class RepoDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private alarms: Alarms;
  private repl: Repl;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.alarms = new Alarms(ctx);
    this.repl = new Repl(ctx, env, "RepoDO", this.alarms);
    migrateReplicated(this.sql, SCHEMA, "RepoDO");
  }

  /**
   * Smart HTTP for one repo: `/<op>` with `x-alethio-repo` and `x-alethio-pusher` set by the
   * Worker's /git route, the only caller.
   */
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const op = url.pathname.match(GIT_OPS)?.[1];
    const repo = req.headers.get("x-alethio-repo") ?? "";
    const pusher = req.headers.get("x-alethio-pusher") ?? "";
    if (!op || !PUSHER.test(pusher)) return new Response("not found\n", { status: 404 });
    if (op === "info/refs") {
      const service = url.searchParams.get("service");
      if (service !== "git-upload-pack" && service !== "git-receive-pack") return new Response("dumb http is not served\n", { status: 403 });
      if (service === "git-upload-pack" && !this.trunk()) return new Response("repository not found\n", { status: 404 });
      return advertisement(service, this.advertised(service, pusher), this.trunk() ?? DEFAULT_TRUNK);
    }
    if (op === "git-receive-pack") return this.receive(req, repo, pusher);
    return this.upload(req);
  }

  private async upload(req: Request): Promise<Response> {
    if (!this.trunk()) return new Response("repository not found\n", { status: 404 });
    const body = await readLimited(req, UPLOAD_MAX_BYTES);
    if (!body.ok) return new Response("upload-pack request too large\n", { status: 413 });
    let parsed;
    try {
      parsed = parseUpload(body.bytes);
    } catch (e) {
      return new Response(`${(e as Error).message}\n`, { status: 400 });
    }
    if (!parsed.done) return uploadResponse(parsed, { ok: true, known: knownHaves(this.sql, parsed.haves), sources: [] });
    return uploadResponse(parsed, planFetch(this.sql, parsed.wants, parsed.haves));
  }

  private async receive(req: Request, repo: string, pusher: string): Promise<Response> {
    const early = this.repl.writable();
    if (early) return json(early.error, early.status, early.headers);
    const body = await readLimited(req, LIMITS.packMax + COMMANDS_MAX_BYTES);
    if (!body.ok) {
      const { commands, sideband } = commandsOf(body.head);
      return this.report(packOver(LIMITS.packMax), commands, sideband);
    }
    let parsed;
    try {
      parsed = parseRequest(body.bytes);
    } catch (e) {
      return new Response(`${(e as Error).message}\n`, { status: 400 });
    }
    const sideband = parsed.caps.includes("side-band-64k");
    if (parsed.commands.length === 0) return new Response(null, { headers: RESULT });
    let pack: PushedPack | null = null;
    if (parsed.commands.some((c) => c.new !== ZERO)) {
      try {
        pack = { bytes: parsed.pack, index: indexPack(parsed.pack) };
      } catch (e) {
        if (e instanceof PackRejected) return this.report(e.message, parsed.commands, sideband);
        throw e;
      }
    }
    const outcomes = this.receivePack(repo, pusher, parsed.commands, pack);
    if ("error" in outcomes) return json(outcomes.error, outcomes.status, outcomes.headers);
    if (outcomes.some((o) => o.ok)) this.wake(this.mirrorJob("pending") || this.setting("registered") === "0" ? 0 : COMPACT_DELAY_MS);
    // Ref updates are `ack=replicated` (§3.1): unconfirmed, the git client sees a failed push and pushes again.
    if (outcomes.some((o) => o.ok) && (await this.repl.settle()) === "unknown") return json(UNKNOWN_OUTCOME.error, UNKNOWN_OUTCOME.status, UNKNOWN_OUTCOME.headers);
    return new Response(reportStatus("ok", outcomes, sideband), { headers: RESULT });
  }

  private report(unpack: string, commands: Command[], sideband: boolean): Response {
    const outcomes = commands.map((c): Outcome => ({ ref: c.ref, ok: false, reason: "unpacker error" }));
    return new Response(reportStatus(`error ${unpack}`, outcomes, sideband), { headers: RESULT });
  }

  /**
   * The CAS (M0-5): every command against the ref's tip now, the pack and the ref versions written
   * in one transaction, or nothing when no command lands. Not resendable: its command keeps only
   * the SHA-256 of what was pushed (§1.8), and a lost push is redone by the git client.
   */
  receivePack(repo: string, pusher: string, commands: Command[], pack: PushedPack | null): Outcome[] | Failure {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      return this.ctx.storage.transactionSync(() => {
        const at = iso();
        const trunk = this.trunk() ?? this.create(repo, DEFAULT_TRUNK);
        if (pack) putCommits(this.sql, pack.index.id, pack.index.commits);
        const deps = this.advertisedVersions(trunk, pusher);
        let stored: string | null = null;
        const outcomes = commands.map((c): Outcome => {
          const tip = this.tip(c.ref);
          const reason =
            refuse(c, classify(c.ref, trunk, pusher), pusher, tip, (a, d) => isAncestor(this.sql, a, d)) ??
            (tip === ZERO && c.new !== ZERO ? conflict(c.ref, this.sql.exec<{ name: string }>("SELECT name FROM refs").toArray().map((r) => r.name)) : null);
          if (reason) return { ref: c.ref, ok: false, reason };
          if (pack && c.new !== ZERO && stored === null) {
            putPack(this.sql, { id: pack.index.id, bytes: pack.bytes, entries: pack.index.entries, level: 0, at });
            stored = pack.index.id;
          }
          const v = this.sql
            .exec<{ id: number }>("INSERT INTO ref_versions(ref, old, new, pack, pusher, at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id", c.ref, tip, c.new, c.new === ZERO ? null : stored, pusher, at)
            .one().id;
          for (const d of deps) this.sql.exec("INSERT INTO version_deps(version, dep) VALUES (?, ?)", v, d);
          if (c.new === ZERO) this.sql.exec("DELETE FROM refs WHERE name = ?", c.ref);
          else this.sql.exec("INSERT INTO refs(name, tip, version) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET tip = excluded.tip, version = excluded.version", c.ref, c.new, v);
          if (c.ref === `refs/heads/${trunk}`) this.enqueueMirror(c.ref, c.new, at);
          return { ref: c.ref, ok: true };
        });
        if (!outcomes.some((o) => o.ok)) throw new NothingLanded(outcomes);
        return outcomes;
      });
    } catch (e) {
      if (e instanceof NothingLanded) return e.outcomes;
      throw e;
    } finally {
      this.repl.commit(sealed("receivePack", pushKey(commands, pack), { repo, pusher, commands, pack: pack?.index.id ?? null }));
    }
  }

  /** `PUT /api/repos/:name`: creates the repo, or changes its trunk. */
  createRepo(name: string, trunk: string, writeId = ulid()): void {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      this.create(name, trunk);
      this.sql.exec("UPDATE settings SET value = ? WHERE key = 'trunk'", trunk);
    } finally {
      this.repl.commit(resend("createRepo", { name, trunk, writeId }, writeId));
      if (this.setting("registered") === "0") this.wake(0);
    }
  }

  /** Only the human sets this, through `PUT /api/repos/:name` with a device cookie (§1.8). Null removes it. */
  setMirror(mirror: MirrorSettings | null, writeId = ulid()): Failure | null {
    const readOnly = this.repl.writable();
    if (readOnly) return readOnly;
    try {
      if (mirror && !MIRROR_URL.test(mirror.url)) return fail(400, { error: "bad_request" });
      if (!mirror) {
        this.sql.exec("DELETE FROM settings WHERE key = 'mirror'");
        this.sql.exec(`UPDATE mirror_jobs SET state = 'superseded' WHERE state IN ${sqlList(OPEN)}`);
        return null;
      }
      this.sql.exec("INSERT INTO settings(key, value) VALUES ('mirror', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify({ url: mirror.url }));
      const trunk = `refs/heads/${this.trunk() ?? DEFAULT_TRUNK}`;
      const tip = this.tip(trunk);
      if (tip !== ZERO) this.enqueueMirror(trunk, tip, iso());
      return null;
    } finally {
      this.repl.commit(resend("setMirror", { mirror, writeId }, writeId));
      if (this.mirrorJob("pending")) this.wake(0);
    }
  }

  view(): RepoView | null {
    const repo = this.setting("name");
    const trunk = this.trunk();
    if (!repo || !trunk) return null;
    const mirror = this.setting("mirror");
    const job = this.sql.exec<MirrorJob>("SELECT id, ref, commit_sha AS 'commit', url, node, state, at FROM mirror_jobs ORDER BY id DESC LIMIT 1").toArray()[0];
    return {
      repo: repo as RepoView["repo"],
      trunk,
      refs: this.sql.exec<RepoRefTip>("SELECT name, tip FROM refs ORDER BY name").toArray(),
      mirror: mirror ? { ...(JSON.parse(mirror) as MirrorSettings), state: job?.state ?? null, commit: job?.commit ?? null } : null,
    };
  }

  /** The mirror jobs handed to `node`, as the jobs it runs; delivery is the caller's. */
  mirrorJobs(node: NodeId): { id: number; job: Job }[] {
    const repo = this.setting("name");
    return this.sql
      .exec<MirrorJob>("SELECT id, ref, commit_sha AS 'commit', url FROM mirror_jobs WHERE node = ? AND state = 'queued' ORDER BY id", node)
      .toArray()
      .map((j) => ({ id: j.id, job: { kind: "mirror_push", repo, url: j.url, ref: j.ref, commit: j.commit } as Job }));
  }

  /** The node's report on a mirror job. */
  mirrorDone(id: number, ok: boolean): void {
    const readOnly = this.repl.writable();
    if (readOnly) throw new ReadOnlyError(readOnly);
    try {
      this.sql.exec("UPDATE mirror_jobs SET state = ? WHERE id = ? AND state = 'queued'", ok ? "done" : "failed", id);
    } finally {
      this.repl.commit(resend("mirrorDone", { id, ok }, `mirror-done:${id}`));
    }
  }

  /** One job for the new trunk tip when a mirror is set; jobs no node finished are superseded. */
  private enqueueMirror(ref: string, commit: string, at: string): void {
    const mirror = this.setting("mirror");
    if (!mirror) return;
    this.sql.exec(`UPDATE mirror_jobs SET state = 'superseded' WHERE state IN ${sqlList(OPEN)}`);
    this.sql.exec("INSERT INTO mirror_jobs(ref, commit_sha, url, node, state, at) VALUES (?, ?, ?, NULL, 'pending', ?)", ref, commit, (JSON.parse(mirror) as MirrorSettings).url, at);
  }

  private mirrorJob(state: MirrorState): MirrorJob | null {
    return this.sql.exec<MirrorJob>("SELECT id, ref, commit_sha AS 'commit', url, node, state, at FROM mirror_jobs WHERE state = ? ORDER BY id DESC LIMIT 1", state).toArray()[0] ?? null;
  }

  /** The home machine, if it is online and its hello advertised `mirror`: the job fetches as `import`. */
  private async mirrorNode(): Promise<NodeId | null> {
    const nodes = (await user(this.env).listNodes()).map((n) => n.node).sort();
    for (const id of nodes) {
      if (!(await user(this.env).isHome(id))) continue;
      const s = await node(this.env, id).status();
      if (s.online && s.capabilities?.features?.includes("mirror")) return id;
    }
    return null;
  }

  /** Registers this repo in UserDO; false while UserDO cannot take it (draining, or an older bundle). */
  private async register(): Promise<boolean> {
    try {
      await user(this.env).registerObject(`repo:default:${this.setting("name")}`, "RepoDO");
      return true;
    } catch {
      return false;
    }
  }

  /** Arms the alarm `ms` from now unless it is already due sooner. */
  private wake(ms: number): void {
    const at = Date.now() + ms;
    const armed = this.alarms.at("own");
    if (armed === null || armed > at) this.alarms.set("own", at);
  }

  /** Compaction, the end of covered chunks' grace, and handing mirror jobs to a node. */
  private async ownAlarm(): Promise<void> {
    if (this.repl.writable()) return;
    const open = this.mirrorJob("pending") ?? this.mirrorJob("pending_credentials");
    const target = open ? await this.mirrorNode() : null;
    const registered = this.setting("registered") === "0" ? await this.register() : null;
    const now = Date.now();
    try {
      this.ctx.storage.transactionSync(() => {
        dropCovered(this.sql, iso(now - CHUNK_GRACE_MS));
        compactOnce(this.sql, iso(now));
        if (open) this.sql.exec("UPDATE mirror_jobs SET node = ?, state = ? WHERE id = ? AND state IN ('pending', 'pending_credentials')", target, target ? "queued" : "pending_credentials", open.id);
        if (registered) this.sql.exec("UPDATE settings SET value = '1' WHERE key = 'registered'");
      });
    } finally {
      this.repl.commit(null);
    }
    const next = [
      due(this.sql) ? now + COMPACT_DELAY_MS : null,
      nextDrop(this.sql),
      this.mirrorJob("pending_credentials") ? now + REASSIGN_MS : null,
      this.setting("registered") === "0" ? now + REGISTER_RETRY_MS : null,
    ].filter((t): t is number => t !== null);
    if (next.length) this.wake(Math.max(0, Math.min(...next) - now));
  }

  /** A new repo also waits to be registered in UserDO's object registry, which the alarm does. */
  private create(repo: string, trunk: string): string {
    if (this.sql.exec("INSERT INTO settings(key, value) VALUES ('name', ?) ON CONFLICT(key) DO NOTHING", repo).rowsWritten) {
      this.sql.exec("INSERT INTO settings(key, value) VALUES ('registered', '0')");
    }
    this.sql.exec("INSERT INTO settings(key, value) VALUES ('trunk', ?) ON CONFLICT(key) DO NOTHING", trunk);
    return this.trunk()!;
  }

  private setting(key: string): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0]?.value ?? null;
  }

  private trunk(): string | null {
    return this.setting("trunk");
  }

  private tip(ref: string): string {
    return this.sql.exec<{ tip: string }>("SELECT tip FROM refs WHERE name = ?", ref).toArray()[0]?.tip ?? ZERO;
  }

  /** Receive-pack shows trunk and the pusher's namespace; upload-pack shows every ref. */
  private advertised(service: "git-upload-pack" | "git-receive-pack", pusher: string): { name: string; tip: string }[] {
    const refs = this.sql.exec<{ name: string; tip: string }>("SELECT name, tip FROM refs ORDER BY name").toArray();
    if (service === "git-upload-pack") return refs;
    const trunk = this.trunk() ?? DEFAULT_TRUNK;
    return refs.filter((r) => classify(r.name, trunk, pusher) === "trunk" || classify(r.name, trunk, pusher) === "own");
  }

  /** The latest version of every ref a pusher is shown, deletions included: what its pack may lean on. */
  private advertisedVersions(trunk: string, pusher: string): number[] {
    const own = `refs/heads/alethio/${pusher}`;
    return this.sql
      .exec<{ id: number }>("SELECT max(id) AS id FROM ref_versions WHERE ref = ? OR ref = ? OR substr(ref, 1, ?) = ? GROUP BY ref", `refs/heads/${trunk}`, own, own.length + 1, `${own}/`)
      .toArray()
      .map((r) => r.id);
  }

  async alarm(): Promise<void> {
    for (const key of this.alarms.due(Date.now())) {
      if (key === "repl") await this.repl.onAlarm();
      else await this.ownAlarm();
    }
  }
}
