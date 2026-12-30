# M4 plan: run anywhere

Status: revision 2, not built. Revision 2 answers the review of revision 1
point by point; §9 lists each point and what changed, or why it did not. It
extends [`ARCHITECTURE.md`](ARCHITECTURE.md)
(§2, §3, §3.1, §4, §7, §10) and the M1, M2 and M3 plans. Section numbers like
§3.1 point at the architecture doc; "M3 §1.6" points at the M3 plan; "M0-4"
and "M0-5" point at `spikes/m0-4-replication/README.md` and
`spikes/m0-5-baby-pando/README.md`, which this plan reads and never edits.

**[P0]** marks a fact that only running something can settle. Each one names
its allowed outcomes in §5. The probe unit P0 writes its findings to
`docs/M4-P0.md` and never edits this plan. U0 applies an allowed outcome as
data. An outcome outside the allowed set stops the run, and this plan is
revised and reviewed again before U0. Rows with a designed fallback (row 1
among them) apply the fallback as data and do not stop.

Facts already observed while writing this plan (2026-11-05, read-only probes,
each re-checked by P0):

| Fact | Observed |
|---|---|
| Cloudflare token | `GET /accounts` lists one account. `workers/scripts`, `workers/subdomain`, `storage/kv/namespaces` and `d1/database` answer `success: true`. `GET r2/buckets` answers code 10042 "Please enable R2 through the Cloudflare Dashboard". |
| Docker | `dockerd` 29.9.2 starts; the default bridge gives a container its own network namespace (172.17.0.2) and the container reaches a listener on the host's bridge address 172.17.0.1. |
| Egress | The session proxy listens on `127.0.0.1:34841`, so a container on a bridge cannot reach it without a forwarder on the bridge address. |
| Images, all at least 14 days old | `node:22.23.3-bookworm@sha256:69a5713e7f4997e96d579aafd78734810e0dac0dd5ee4621d72c27a2891a4088` (2026-10-21, includes `git`); `dolthub/dolt:2.5.0@sha256:033e43da185c01b9c44714dc7366d4087733ad2a430f83689fcbba049732ef4d` (2026-10-17; a layer blob downloads through the proxy); `ghcr.io/denoland/celld@sha256:22bca1b40a9e4c434cc149d8913d7eaafa9792961a8c05f9fecf921d416216dc` (0.6.3, already local). |
| Clients | git 2.43.0, node v22.23.4 (`node:sqlite` loads, with an experimental warning). |
| Cloudflare account state | `GET workers/scripts/alethio-dev/settings` answers 10007 "This Worker does not exist", so the first deploy creates `alethio-dev` and applies migrations `v1` to `v4` in order on an empty script. The only Worker is `m0-2-portability` (migration tag `v1`, classes `Ledger`, `Room`). Subdomain `<subdomain>`. `GET subscriptions` returns `[]` and `workers/account-settings` says `default_usage_model: standard`: no paid Workers plan is visible, so the plan assumes Workers Free limits until P0 row 14 says otherwise. |
| Disk | 19 GB free of 252 GB on `/`. Docker holds only the Celld image (221 MB). `target/` is absent. |
| Control-plane SQL | 9 `INSERT OR REPLACE` sites (`user-do.ts` 374, `board-do.ts` 117 and 123, `topic-do.ts` 22, `util.ts` 45 and 61, `swarm-do.ts` 610, 722 and 865). Every table is a rowid table with a declared primary key except `a2a_sends`, which is deployment-local. `agents.session` is a secondary `UNIQUE`. No `WITHOUT ROWID`, no `AUTOINCREMENT`, no `REAL` column. `ALETHIO_LIVENESS_MS` is the M1 binding (default 45 000) after which a silent node link counts as offline. |
| Wrangler | `wrangler` 4.157.0 is already a dev dependency of `apps/control-plane` (catalog entry). |

## Goal

The user's control plane runs on any of three targets from one bundle, and
moves between them without losing work. Agents run on any of the user's
machines.

1. **Two machines.** A second execution node runs in its own Docker
   container (its own filesystem, network namespace, hostname and node
   identity) and enrolls into the same `UserDO`. Each node advertises its
   harnesses and workspace providers. Sessions and spawns are placed by
   capability. One agent tree spans both nodes: a parent on node 1 spawns a
   child on node 2. Work for an offline node queues, and moves to another
   capable online node when the user allowed it.
2. **Cloudflare.** The same `dist/worker.js` that local workerd runs is
   deployed to the dev Worker `alethio-dev` on the user's account. Nodes and
   the PWA connect to it.
3. **Replication (§3.1, M0-4).** Every replicated object ships its log by
   `seq` from a local workerd primary to a Cloudflare replica (and to a Celld
   replica if P0 finds the pinned image runs the bundle). The log carries
   row changes, and the domain logs ride inside it (§1.3 states the §3.1
   amendment and its fallback). Promotion is explicit and user-wide: a
   planned hand-off fences every object first, a force-promote runs only
   when the old primary is unreachable. Each epoch starts with an epoch
   marker; epochs carry the deployment's index; a deposed primary parks and
   re-sends what it acked; `TaskBoardDO` claims and contracts ack only after
   the named sync replica has them.
   `agentctl replicate | promote | migrate`; migration is replicate then
   promote over the object registry in `UserDO`. The phone reads from a
   replica.
4. **Repo remote (§7.2, M0-5).** `RepoDO` stores each push's pack as
   immutable chunks in its own SQLite, moves refs by compare-and-swap,
   advertises trunk plus the pusher's branches, indexes packs with a
   hand-written indexer, and compacts packs on an alarm. Agents on both nodes
   push and fetch through it. Mirroring trunk to GitHub is configurable and
   tested only against a local bare repository.
5. **Workspace providers behind one interface**: `git-worktree` (M1 to M3),
   `repo`, `container` (one Docker container per agent with its own
   worktree), `dolt` (versioned SQL with the `dolt` binary taken from the
   pinned `dolthub/dolt` image and run on the host). No agent is given a
   Docker-capable CLI or socket.
6. **GitHub as a Source.** A signed `issue_comment` or
   `pull_request_review_comment` webhook opens a work item. Tested by
   replaying signed sample payloads.
7. **PWA.** Machines with online state and capabilities, the machine of each
   agent, replication status (primary, replica lag, epoch) and a promote
   action with confirmation.

M4 is done when `scripts/e2e-m4.sh` prints `VERDICT: PASS` on two consecutive
runs, each with at most one retry per model-driven scenario and two in all
(§6 retry policy); `scripts/e2e-m3.sh`,
`scripts/e2e-m2.sh` and `scripts/e2e-m1.sh` each print `VERDICT: PASS` once;
and `scripts/test-all.sh` prints `ALL GREEN`. Then the M4 paths are pushed to
`main` (U7).

The acceptance run proves, with real harness processes, real `deepseek-flash`
calls, real workerd, real Cloudflare, real Docker and a phone-sized Chromium:
a session started from the phone against the Cloudflare control plane runs a
Claude Code parent on node 1 and a Codex child on node 2 that share code
through the `RepoDO` remote; every object's log replicates from the local
primary to the Cloudflare replica with matching chain hashes and matching
independent per-table digests; a planned hand-off
promotes the replica with zero lost writes while a session keeps running; a
force-promote with the old primary paused (`SIGSTOP`) shows park-and-resend
with no loss; a migration moves every object of the user from local to
Cloudflare; the container and dolt providers each run one agent task; and a
replayed signed GitHub webhook opens a work item.

Out of scope for M4:

- Automatic failover. Promotion is always a human or `agentctl` act (M0-4).
- R2 for packs, unless P0 finds a bucket can be created (§5 P0 row "R2").
  The observed answer is code 10042, so packs live in `RepoDO` SQLite chunks
  on every target.
- Real GitHub delivery and a real push to GitHub (no credentials here; both
  are recorded BLOCKED in the README).
- The resolver agent, integrator merges into trunk, rewind, and
  `workspace.read/edit/history` MCP tools (§7.1 items 1, 5, 6). `RepoDO`
  serves git only.
- `diff`, `merge` and `describe` on the workspace interface. M4 calls
  `prepare`, `checkpoint` and `discard` only, so the interface has only those
  (§1.12).
- A TLA+ model (§7.2 asks for one "before M4"). M4 ships the M0-4 invariants
  as an executable seeded simulation over the pure role machine instead
  (R2), and leaves TLA+ open (§8).
- Multi-user. One user per deployment, `user:default`, as in M1 to M3.
- Network isolation for container agents (host network, §3) and Windows or
  macOS nodes.
- Calling any model other than `deepseek-flash`.

Carried over from the M3 review, all in scope (§1.13): (a) a pairing link
with a ticket that skips the shared queue; (b) `createSession` and the
`a2a_tasks` insert in one transaction; (c) `wait_for` checks roster and
ancestry; (d) `a2a_reply` accepted only for the session's own pending
`a2a_out`; (e) concurrent creates with one `client_request_id` make one
session; (f) the gateway fence becomes a hard reservation; (g) secrets set
after node start are scrubbed by exact value; (h) no `No such file` noise in
the secret scan.

## What M4 reuses

| From | Reused as |
|---|---|
| M0-4 | Push shipping with the `(prev seq, prev epoch)` check, the epoch marker as the first entry of each epoch, `epoch = (floor(seen / 16) + 1) * 16 + index`, quarantine then rebase by idempotency key, "unknown outcome" (503) for a failure after the local commit, `ack=replicated` for compare-and-set records, and the nine invariants as the simulation's properties. |
| M0-5 | The smart HTTP v0 subset (receive-pack `report-status delete-refs side-band-64k ofs-delta no-thin quiet`; upload-pack `multi_ack_detailed side-band-64k ofs-delta no-progress symref`), the `lean` indexer on `node:zlib`, pack splicing for fetch and compaction, the CAS rule for advertised and unadvertised refs, and the conformance checks (clone, two branches at once, same-branch race, fetch after many pushes, `--force-with-lease`). Ported into `apps/control-plane/src/git/`, not imported from `spikes/`. |
| M0-2 | The minimal shared `wrangler.jsonc`; Cloudflare-only settings as deploy flags; `CLOUDFLARE_API_TOKEN=proxy-injected`; the pinned Celld image and its esbuild mount. |
| M1 to M3 | `UserDO`'s `objects` registry; `SessionDO.events` with its `eid` uniqueness and the node's `Gap` path that already re-sends from `expected_node_seq` "for a restored or promoted log" (`connector.rs`); `epoch` events (`EpochMarker`, epoch 16 today); the M3 fork snapshot (temporary index, exclusions, trailers); peer binding; `migrate()` and `schema_version`; the SwarmDO, board and topic logs; the e2e helpers in `scripts/e2e/lib.mjs`; e2e-m1 to m3 as regressions. |

## 1. Data shapes

These come first; every later unit codes against them. Wire and API shapes go
in `packages/protocol/rust` (the source of truth), are generated into
`packages/protocol/ts/src/generated/` by `scripts/protocol-gen.sh`, get a
hand-written parser in `parse.ts` with valid and invalid fixtures, and
`scripts/protocol-check.sh` fails on drift and on any disagreement between
the Rust and TypeScript parsers, as in M1 to M3. The replication wire
(between control planes, and read by `agentctl` and the e2e) is a protocol
shape too, so a second implementation can never drift from it.
Control-plane-local shapes are TypeScript only and are marked so. Node-local
shapes are Rust only and are marked so. `PROTOCOL_VERSION` stays 1: every
node-facing addition is an optional field or a frame sent only to a node
whose `hello` names the feature.

### 1.1 New identifiers and enums

```ts
type CpId       = string & { __brand: "CpId" }       // ^[a-z][a-z0-9-]{0,15}$: one deployment of the user's control plane ("local", "cf", "celld")
type CpIndex    = number & { __brand: "CpIndex" }    // 1..15, unique in the user's deployment set; the low 4 bits of every epoch it mints
type ObjectName = string & { __brand: "ObjectName" } // a DO name as UserDO registers it: "session:<ulid>", "swarm:<ulid>", "repo:default:<repo>", ...
type ReplClass  = "UserDO" | "RegistryDO" | "SessionDO" | "SwarmDO" | "TaskBoardDO" | "TopicDO" | "RepoDO"   // NodeDO is not replicated (§1.3)
type RepoName   = string & { __brand: "RepoName" }   // ^[a-z][a-z0-9-]{0,31}$
type GitRef     = string & { __brand: "GitRef" }     // "refs/heads/<name>", <name> per `git check-ref-format --branch`, <= 200 bytes
type Sha1       = string & { __brand: "Sha1" }       // 40 lowercase hex
type DoltDb     = string & { __brand: "DoltDb" }     // ^[a-z][a-z0-9_]{0,31}$
type DoltHash   = string & { __brand: "DoltHash" }   // 32 chars of [0-9a-v]
type WorkspaceProviderId = "git-worktree" | "repo" | "container" | "dolt"
type SourceName = string & { __brand: "SourceName" } // ^[a-z][a-z0-9-]{0,31}$
type WorkItemId = string & { __brand: "WorkItemId" } // "wi_<ulid>"
type NodeTarget = string                             // tool grammar: "same" | "any" | <node name> | <node id>
type OnOffline  = "wait" | "move"
```

`Epoch` keeps its M1 meaning, `16 * round + index`. M1 to M3 objects are at
16 (round 1, index 0). M4 deployments have index 1 or more, so an M4 epoch is
never equal to an M3 one. "Node-tagged epochs" in the definition are tagged
with the index of the *control-plane deployment* that minted them, which is
what M0-4 called the node.

### 1.2 Deployments, roles and epochs

Each deployment knows itself from three bindings: `ALETHIO_CP_ID`,
`ALETHIO_CP_INDEX` and `ALETHIO_CP_URL` (its public URL, the one a browser
uses). Whether one deployment can reach another is a fact about the pair,
not about either deployment, so it is measured, never configured. The
user's set of deployments is two tables in `UserDO`, both replicated:

```ts
interface CpEndpoint { cp: CpId; index: CpIndex; url: string }          // url: the public URL; same for every viewer
interface CpLink { from: CpId; to: CpId; url: string; checked_at: string } // `from` reached `to` at `url` with POST /repl/_/hello
interface CpMember extends CpEndpoint { sync: boolean }                    // sync: the one replica ack=replicated waits for
```

```sql
CREATE TABLE deployments(cp TEXT PRIMARY KEY, idx INTEGER NOT NULL UNIQUE, url TEXT NOT NULL, sync INTEGER NOT NULL DEFAULT 0)
CREATE TABLE cp_links(src TEXT, dst TEXT, url TEXT NOT NULL, checked_at TEXT NOT NULL, PRIMARY KEY (src, dst))
```

`idx` is `UNIQUE` in the table, and `replicate` reads the new deployment's
`ALETHIO_CP_ID` and `ALETHIO_CP_INDEX` from its `hello` answer before
inserting: a taken index is `409 index_taken`, a taken id with another
index is `409 identity_mismatch`. So epoch uniqueness (M0-4's EpochUnique)
rests on a constraint, not on the operator. At most one row has `sync = 1`
(a partial unique index).

A URL that depends on who is looking (node 2 reaches local workerd at the
bridge address, not at `127.0.0.1`) is never in these tables. Nodes keep
their own per-deployment URLs in `node.sqlite` (`cps`, §1.10), and a link's
`url` is the one its `from` side measured.

**Transfer direction rule (one rule for every transfer).** Between a primary
P and a replica R: if `cp_links` has P→R, P pushes (`ship`); otherwise, if it
has R→P, R pulls from P (`pull`); otherwise the pair has no route. `replicate`
measures both directions of every pair with `hello` (§1.4: the primary
calls the new member, and each member reports which others it reached, at
their public URLs or through its `ALETHIO_OUTBOUND_VIA` rewrite) and refuses a pair with neither
(`409 no_route`). `agentctl replicate --refresh-links` re-measures every
pair. So a laptop always dials: it pushes while it is the primary and pulls
while it is a replica. This is M0-4's open point ("the laptop has to hold an
outbound connection the cloud can push over, or pull in that direction"),
settled as pull.

**Sync replica and async replicas.** `ack=replicated` waits for exactly one
named replica, the sync replica: the first replica registered, or the one
named by `agentctl replicate --sync <cp>`. Every other replica is async and
never delays an ack. A sync replica that does not answer makes claims and
contracts answer `503 unknown_outcome` after 5 s, and the Replication view
says "claims paused: sync replica <cp> unreachable" with a button to pick
another member as sync. Force-promote is allowed only to the sync replica
(`409 not_sync` otherwise), because only it is known to hold every acked
claim. After a hand-off the old primary becomes the sync replica, since it
held every entry when it drained. In the e2e, Cloudflare is sync and Celld
is async.

**Who a replica follows.** A replica follows the primary with the highest
epoch it can learn of. Every tick in which its primary neither pushed nor
answered a pull for three ticks, it asks every deployment it has a link to
for `role` and switches to the highest-epoch primary. It then pulls if it has
a link to that primary; otherwise it waits for that primary to push (which
the primary does to every replica it has a link to); with neither, it is
`detached` in `ReplicationStatus` and catches up by snapshot when a link
appears. A hand-off does not fork history, so a replica's cursors stay valid
across it. After a force, a replica holding entries past `forced_from.seq`
gets `mismatch`, discards its state and bootstraps from a snapshot of the new
primary. Replicas never park: parking is only for writes a deposed primary
acked. An entry or ship from a lower epoch than the replica has seen is
`409 stale_epoch`, as before.

Every replicated object holds one role per deployment, a state machine in
the pure module `repl/role.ts`:

```ts
type Role =
  | { role: "primary";  epoch: Epoch }
  | { role: "draining"; epoch: Epoch; target: CpId; since: string }   // hand-off in progress: writes answer 503 draining
  | { role: "replica";  epoch: Epoch; primary: CpId }                 // read-only; applies entries at or above epoch
  | { role: "deposed";  epoch: Epoch; seen: Epoch; primary: CpId }   // met a higher epoch: quarantine, re-snapshot, resend
  | { role: "fresh" }                                                 // no state yet on this deployment (before the first snapshot)
```

| From | Event | To | Effect |
|---|---|---|---|
| (none) | object created on this deployment | primary(epoch of the UserDO) | first entry is an `epoch` entry |
| fresh | first snapshot page arrives | replica | import pages, then apply entries after `as_of` |
| primary | `handoff(target)` | draining | writes answer `503 draining` with `retry_after_ms: 200` |
| draining | target acked the tip and assumed (push) or released (pull) | replica(primary = target) | none; node links were closed at the fence (below) |
| draining | hand-off cancelled or timed out (30 s) before the first assume of the user's set | primary | same epoch; nothing was lost |
| replica | `assume` / own `release` reply | primary(next epoch) | writes the `epoch` entry first |
| replica | `force` | primary(next epoch) | records `forced_from: {cp, tip}` in the `epoch` entry |
| primary or draining | a ship or pull reply carries a higher epoch | deposed | stops acking at once |
| deposed | quarantine done, snapshot imported, parked commands re-sent | replica(primary = new) | §1.4 |
| any | an entry or ship with a lower epoch than seen | same | refused `409 stale_epoch` with the higher epoch |

`next epoch = (floor(seen / 16) + 1) * 16 + ALETHIO_CP_INDEX`, where `seen` is
the highest epoch this object has met. Two simultaneous force-promotes on two
deployments therefore mint different epochs and the higher one wins (M0-4
s5). The unit of promotion is **the user's whole object set**, driven by
`UserDO` (§1.5), because DOs cannot call DOs on another deployment, so a
session whose primary is on Cloudflare cannot use a swarm whose primary is on
the laptop. The unit of shipping stays the single object.

**User-wide hand-off (fence, drain, assume).** There is never a moment in
which some objects are writable on the source and others on the target:

1. **Fence.** The source `UserDO` enters `draining(target)` first, so new
   sessions, spawns and registry writes answer `503 draining`. Then every
   registered object enters `draining(target)` (eight in flight at a time,
   any order, because draining objects accept no writes from anyone). Then
   the source `UserDO` tells the source `NodeDO` of every node in its `nodes`
   projection to close node links with `moved { to: target, reason:
   "handoff" }`. `NodeDO` is not replicated, but it is a DO on the source
   deployment, so this is an ordinary local call.
2. **Drain.** Each object ships (or is pulled) to its own tip and the target
   acks it. A target `NodeDO` that receives a node connect while its
   `UserDO` is not yet primary closes with 4503 `not_yet`; the node retries
   the same target every 250 ms for up to the hand-off timeout, then falls
   back to its reconnect order (§1.10).
3. **Assume.** The target's objects assume in any order, eight at a time,
   and the target `UserDO` assumes last. The first assume is the point of no
   return. Before it, a cancel or 30 s without progress returns every object
   on the source to `primary` at the same epoch. After it, the orchestrator only
   rolls forward: it retries the remaining assumes, and if the source
   becomes unreachable mid-way, the remaining objects are force-promoted on
   the target (they are fully drained, so nothing is parked).

**Cross-object calls inside the window.** Every DO-to-DO write call answers
`503 draining` while its callee drains and `409 read_only` while the callee
is a replica that has not assumed yet. Internal callers treat both as
"retry later", never as failure: `SessionDO`'s summary push to `UserDO` is
re-derived by `onPromoted` (M3's `pushed_seq` path), `SwarmDO`'s calls to
`SessionDO.appendCp` and to `TaskBoardDO` stay in its durable outbox and
are re-driven after `onPromoted`, and `NodeDO` does not ack a node batch
whose `SessionDO.append` failed, so the node re-sends it (M1 `Gap` path).
External callers (the PWA, `agentctl`, the node's hub for `coord`) get the
`503` with `retry_after_ms: 200` and retry with the same idempotency key.
`repl-orchestrate.test.ts` covers a summary push, an `appendCp` and a
`board_claim` that each land mid-fence and mid-assume, and asserts each is
applied exactly once after the target `UserDO` assumes.

**Replication set identity (addendum after the review of c4976ef).**
Deployment ids and indexes are reused from one set of deployments to the
next: a wipe, a re-setup, or a migration from the laptop to a server leaves
`local` as `local` and `cf` as `cf`. So neither a message's `from` nor its
epoch can tell a member from a peer still running an earlier set, and three
review rounds patched such strays case by case. The set gets an identity of
its own. Epochs fence primaries inside one set; the set id tells sets apart.

```ts
type SetId = string & { __brand: "SetId" }   // "set_<ulid>", minted by the UserDO that creates the set
// Control-plane local: what UserDO's `attach` (and `join`) binds an object to, kept in its repl_state.
interface Conf { name: ObjectName; set: SetId; primary: CpId; userEpoch: Epoch; members: CpMember[]; links: CpLink[] }
// Every request between deployments carries the sender's set: ShipBatch, PullRequest, SnapshotRequest,
// the import body, AssumeRequest, ReleaseRequest, ResendRequest, and the follow rule's `role` asks.
type WrongSet     = { error: "wrong_set"; set: SetId | null }   // 409: the receiver's set; null while nothing attached it
type InAnotherSet = { error: "in_another_set"; set: SetId }     // 409 on replicate: the new member is bound to another set
```

1. **Minting.** `replicate` on a deployment whose `UserDO` is in no set mints
   one: the first setup, and the first setup after a wipe of that
   deployment. Nothing else mints one. A hand-off, a migration (replicate,
   then hand-off) and a force keep the set and move the primary by epoch.
2. **Learning it.** A new member learns the id from `join`, which binds its
   `UserDO`; that `UserDO`'s sweep then attaches each object with it. A
   `join` that names another set than the one the member's `UserDO` is bound
   to is refused, and `replicate` answers `409 in_another_set` with nothing
   changed on either side: one call never discards another set's data. Wipe
   that deployment first, or replicate from its own set's primary.
3. **Binding.** An object belongs to the set of its last attach. An attach
   that names another set than the one the object holds drops everything it
   holds (log, captured rows, role, `seen`, parked entries, peer progress),
   because that history is the other set's. One case keeps its rows: an
   object written here before any attach (a primary by default) on the
   deployment the set names primary holds the user's own data from before
   replication; it moves up to the set's epoch as before.
4. **Refusal.** A request whose `set` is not the object's, and every request
   to an object nothing attached yet, answers `409 wrong_set` before anything
   else is read or written: no epoch, `seen`, role, peer or log change. The
   sender records it as that peer's `last_error`, changes nothing either, and
   retries on its next tick, so a stray peer neither deposes a member nor is
   deposed by one. A reply comes from an object that admitted the request,
   so replies carry no set. Introspection without a set (`role`, `digest`,
   `state`) still answers any holder of the replication secret.
5. **Re-forming.** A wiped member answers its old set `wrong_set` with set
   null until that set's primary replicates to it again. That `replicate`
   joins it to the same set and re-measures its links, so the conf changes
   and the sweep attaches every object again. An attach drops every peer
   ack the object holds, because a member may have lost what it acked: the
   primary asks each member afresh, and the wiped one, holding nothing,
   answers `need_snapshot` and is re-snapshotted, whether or not the object
   changes again. Until then status on the primary counts the object as
   behind that member: a member is caught up on an object only once a report
   made under the current conf carries its ack at the tip, so an object not
   re-attached or not reported since counts its whole tip. A hand-off drops
   the target's ack at the fence, so the drain waits for an ack the target
   gives after it: a hand-off to a member that is not caught up waits for
   it, and is cancelled after 30 s if it does not catch up (a wiped member
   nobody replicated to again answers `wrong_set` and never does).
   `repl-rejoin.test.ts` covers the three cases. A wiped primary starts a
   new set at its next `replicate`; a member still bound to the old set
   refuses to join it until that member is wiped too.
6. **Attach before replicating.** Only an attached object takes its set's
   log, so a replica's `UserDO` sweeps as soon as a ship of its own log
   lands. On the set's primary, the attach of an object nothing wrote yet
   writes its initial epoch entry. So every object of the set has a log
   that members follow and that status counts lag against, and its pages
   carry the set's epoch: a page at epoch 0 is stale to a deposed primary
   that made the object after the force and must re-snapshot it to re-send
   that write.

What the set id removes: the primary-by-default exceptions in `ship`, `pull`
and `import`, and the first-attach reset of an object whose `seen` is above
the set's epoch. The reset could not tell an earlier set's orphan from a
replica that is ahead of its own lagging `UserDO`, so it dropped that
replica's log (the primary's next ship re-snapshotted it, and a force in
between lost acked entries). Now an unattached object takes nothing, and an
attached one keeps whatever its own set gave it.

Not covered: a request to an object that never existed on this deployment
still instantiates its Durable Object, which creates its empty tables before
the refusal, because a DO migrates on construction. It holds no replication
state, so it fences nothing, and the set's own attach binds it as usual.

### 1.3 The replication log

M0-4 replicated an append-only event log. Here every replicated class has
state beyond its domain log (`UserDO` is not event-sourced at all; `SessionDO`
keeps `meta.info`, the registry snapshot and the summary fold). So the
replicated log is **physical**: every row change to a captured table, cut
into entries by `seq`. The domain logs (`SessionDO.events`, the swarm, board
and topic `log` tables) ride inside it as ordinary rows, so a replica's
tables are byte-identical to the primary's, and every read route works on a
replica unchanged.

**§3.1 amendment.** §3.1 says "every other table in a DO is a projection
rebuilt from" the event log, and that replication ships "each object's new
log entries (by `seq`)". M4 keeps shipping by `seq`, but what it ships is
the object's replication log of row changes, not its domain event log, and
it stops treating non-event tables as projections. The domain event log is
still the record the user reads and the source of `eid` idempotency. U6
writes this as an `**M4 decision.**` line under §3.1.

```sql
-- in every replicated DO, added by U3's migration step
CREATE TABLE repl_log(seq INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, ts TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('changes','epoch')), cmds TEXT NOT NULL, changes TEXT NOT NULL, sha TEXT NOT NULL)
CREATE TABLE repl_pending(id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT NOT NULL, op TEXT NOT NULL, data TEXT NOT NULL)  -- filled by triggers
CREATE TABLE repl_state(key TEXT PRIMARY KEY, value TEXT)       -- role, epoch, seen, peers' cursors; never captured
CREATE TABLE repl_quarantine(seq INTEGER, epoch INTEGER, entry TEXT, parked_at TEXT, resent_at TEXT, outcome TEXT,
  PRIMARY KEY (seq, epoch))
CREATE TABLE local_meta(key TEXT PRIMARY KEY, value TEXT)      -- deployment-local keys moved out of `meta` (U3)
CREATE TABLE epochs(epoch INTEGER PRIMARY KEY, body TEXT)      -- captured: one EpochEntryBody per epoch this object has had
```

```ts
interface ReplEntry {
  seq: number; epoch: Epoch; ts: string
  kind: "changes" | "epoch"
  cmds: ResendCmd[]        // the external writes that produced these changes; [] = derived (alarm, outbox, progress)
  changes: RowChange[]     // [] for kind epoch
  sha: string              // sha256(prev.sha + "\n" + JCS({seq, epoch, ts, kind, cmds, changes})); genesis prev = 64 "0"
}
type RowChange =
  | { t: string; op: "put"; row: Record<string, SqlJson> }        // the full new row
  | { t: string; op: "del"; key: Record<string, SqlJson> }        // primary-key columns only
  | { t: string; op: "tbl"; rows: Record<string, SqlJson>[] }     // fallback mode only (below): the whole table
type SqlJson = string | null
  | number                                                         // an SQLite INTEGER with |n| <= 2^53 - 1
  | { $int: string }                                               // an SQLite INTEGER outside that range, as decimal
  | { $real: string }                                              // an SQLite REAL, as printf('%!.17g')
  | { $hex: string }                                               // a BLOB as lowercase hex
type ResendCmd =
  | { method: string; args: JsonValue; key: string }               // a resendable public RPC, its arguments, its idempotency key
  | { method: string; key: string; args_sha256: string; resend: false }   // a non-resendable RPC: no arguments are stored
interface EpochEntryBody { epoch: Epoch; primary: CpId; mode: "initial" | "handoff" | "force"; previous: Epoch | null
  forced_from: { cp: CpId; seq: number; sha: string } | null }
// A kind "epoch" entry is the first entry of each epoch (M0-4 rule 1). Its changes are one put into the captured table
// epochs(epoch PK, body), and in a SessionDO also the `epoch` event row, so the user sees each hand-off in the session log.
```

**Canonical JSON.** Every hash in M4 (the chain sha, table digests, fixture
checks) is SHA-256 over RFC 8785 (JCS) serialization: object keys sorted by
UTF-16 code units, no whitespace, JCS string escaping. Because `SqlJson`
never holds a float (reals travel as `$real` strings) and every bare number
is a safe integer, the JCS number rules reduce to integer printing, which
Rust, TypeScript and `m4.mjs` all do the same way. The U1 fixture log
includes a key outside the BMP, a `$int` of 2^63 - 1, a `$real` of 0.1 and
an empty BLOB, so a sort by UTF-8 bytes or a lossy integer fails
`protocol-check.sh`.

**Capture.** U3 adds, after every class's migration steps, `AFTER INSERT`,
`AFTER UPDATE` and `AFTER DELETE` triggers on each captured table that write
`json_object(...)` of the new row, or the key of the deleted row, into
`repl_pending`, guarded by `WHEN (SELECT value FROM repl_state WHERE key =
'capture') = '1'`. Each column is written by type: `CASE typeof(c) WHEN
'blob' THEN json_object('$hex', hex(c)) WHEN 'real' THEN json_object('$real',
printf('%!.17g', c)) WHEN 'integer' THEN CASE WHEN abs(c) > 9007199254740991
THEN json_object('$int', CAST(c AS TEXT)) ELSE c END ELSE c END`. The
trigger SQL is generated from `pragma_table_info` by one function,
`installCapture(sql, cls)`, and regenerated after each migration step, so a
new column is captured without a hand edit. **[P0]** confirms `CREATE
TRIGGER` with `json_object`, `hex` and `printf` works in DO SQLite on
workerd, Cloudflare and Celld.

**What capture forbids**, enforced by `check-hooks.mjs` over the SQL
strings in every replicated class and by `installCapture` at run time:

- `INSERT OR REPLACE`, `REPLACE INTO` and `UPDATE OR REPLACE` on a captured
  table. A REPLACE that deletes a row on a secondary `UNIQUE` conflict fires
  no `DELETE` trigger unless `recursive_triggers` is on, so the replica keeps
  a row the primary lost. U3 rewrites the 9 sites as `INSERT ... ON
  CONFLICT(<pk>) DO UPDATE SET ...`, which fires the `UPDATE` trigger and
  raises on a secondary conflict instead of deleting silently. R1b has a test
  that fails on the old form: it inserts two `agents` rows that collide on
  `session` through a REPLACE and asserts the replica's table digest equals
  the primary's.
- A captured table without a declared primary key, or with `AUTOINCREMENT`
  (`sqlite_sequence` is not captured, so a promoted replica would reuse
  ids). `repl_pending` uses a plain `INTEGER PRIMARY KEY` for the same
  reason.

Snapshot pages walk each table in primary-key order with a keyset cursor
(the last row's key columns), never by `rowid`, so `WITHOUT ROWID` tables,
composite keys and rows a REPLACE moved to a new rowid are all handled.

**Fallback mode (P0 row 1, outcome B).** If triggers fail on Cloudflare,
capture falls back to domain-log shipping plus table snapshots, selected per
deployment set by `REPL_MODE = "log+tables"` in U0's P0 data:

- The domain log tables (`SessionDO.events`, `SwarmDO.log`,
  `TaskBoardDO.log`, `TopicDO.log`, `RepoDO.ref_versions`, `RepoDO.packs`
  and `RepoDO.pack_chunks`) are captured by explicit `repl.note(table, op,
  row)` calls at their append sites (five helpers, found by
  `check-hooks.mjs`, which fails on an insert into a log table that is not
  followed by `note`). These ride as `put` changes by `seq`, as §3.1 says.
- Every other captured table travels as `tbl` changes: a full copy of each
  non-log table of the object, cut into its own entry at most every 5 s
  while the object has committed since the last copy, and always as the
  last entry of a drain. The replica replaces the table's rows in one
  transaction. These tables are small (kilobytes) in every class.
- Hand-off loses nothing (the drain ends with a full copy). A force loses
  non-log changes after the last copy only on the deposed side, and those
  come back by command through park-and-resend, as in physical mode.
- Table digests, the role machine, transport and promotion are unchanged.
  P0 runs before R1a, so R1a builds only the mode P0 selected; its test names
  stay the same, and in fallback mode the "every captured table" tests read
  "every log table, and every other table after the next copy".

Captured tables are every table except the ones in one registry,
`LOCAL_TABLES` in `repl/classes.ts`:

| Class | Not captured (deployment-local) | `onPromoted` (runs once when this deployment becomes primary) | Resendable methods (`cmds`) | `ack=replicated` |
|---|---|---|---|---|
| `UserDO` | `pairing_codes`, `a2a_sends`, `login_nonces`, `repl_*`, `local_meta` | mark every `nodes` row offline; re-arm alarms | `createSession`, `a2aCreate`, `registerObject`, `enroll` (the device row a successful pairing claim wrote, which holds only hashes; the claim itself is not resendable because codes are local), `revokeA2aTokens`, `putSource`, `dismissWorkItem`, `putDeployment`. Non-resendable (stored as `args_sha256` only, §1.3 below): `mintA2aToken`, `addCredential`, `mintSourceSecret`, `ingestWebhook` | none |
| `RegistryDO` | `repl_*`, `local_meta` | none | `put`, `remove` | none |
| `SessionDO` | `repl_*`, `local_meta` (`kicked_seq`, `pushed_seq`, `backoff_ms` move here in U3) | reset delivery cursors, kick its node, re-push progress from `swarm_acked` (idempotent by M3's `charged_seq`) | `append` (node events, key = the batch's eids), `appendCp`, `decide`, `cancel`, `closeRequest` | none |
| `SwarmDO` | `repl_*`, `local_meta` | re-arm alarm, re-drive the durable outbox | `coord` (key = call id), `kill`, `progress` | `coord` with `board_claim`, `board_release`, `board_contract` |
| `TaskBoardDO` | `repl_*`, `local_meta` | none | the board ops SwarmDO calls | `claim`, `release`, `contract` |
| `TopicDO` | `repl_*`, `local_meta` | none | `subscribe`, `publish` | none |
| `RepoDO` | `repl_*`, `local_meta` | re-arm the compaction alarm | `createRepo`, `setMirror`. Non-resendable: `receivePack` (§1.8: a lost push is redone by the git client) | ref updates (`receivePack`'s CAS) |
| `NodeDO` | everything: not replicated | n/a: a new primary's `NodeDO` starts empty and learns capabilities and sessions from the next `hello` and from `UserDO` | n/a | n/a |

**Cutting entries.** Each mutating RPC ends with `this.repl.commit(cmd)`,
which (synchronously, in the same implicit transaction as the writes) moves
`repl_pending` into one or more `repl_log` entries of at most 1 MiB each
(the command rides on the last one), and schedules shipping. Writes from
alarms and internal hooks commit with `cmd = null`. A test in R1a calls every
public method of every class from fixtures and asserts `repl_pending` is
empty afterwards, so a method that forgets `commit` fails CI instead of
silently batching into the next entry.

**Commands never carry secrets or bulk.** A method that receives or returns
a secret (`mintA2aToken`, `addCredential`, `mintSourceSecret`) or a large
body (`ingestWebhook` up to 1 MiB, `receivePack`) is non-resendable: its
`cmds` element stores the method, its idempotency key and the SHA-256 of
its arguments, nothing else. A parked entry holding one is marked
`not_resendable` in `repl_quarantine`, and the Replication view lists it
("re-issue: A2A token for <endpoint>") so the human re-issues it; GitHub's
own redelivery re-sends a webhook, deduplicated by delivery id. The domain
rows those methods write (token hashes, sealed source secrets, work items)
are captured like any other row. R1a's test calls each non-resendable method
with a sentinel argument and asserts the sentinel is in no `repl_log.cmds`
and no `repl_quarantine` row; scenario Z scans both on every deployment.

**`ack=replicated`.** `await this.repl.commitReplicated(cmd)` commits, ships
or waits for pulls, and returns `"replicated"` when the sync replica (§1.2)
has the entry, or `"unknown"` after 5 s. Async replicas never delay it. The caller answers an unknown outcome as `503
unknown_outcome` (M0-4 rule 4); the node's hub retries with the same call id.
With no replicas configured it returns at once.

**Applying.** A replica applies an entry inside `transactionSync` with
`capture = 0`: `put` is `INSERT OR REPLACE` of the full row, `del` deletes by
key, and it stores the entry verbatim in its own `repl_log`. Both operations
are idempotent and order-preserving, so a fuzzy snapshot plus every entry
after its `as_of` converges to the primary's state (the redo rule of fuzzy
checkpoints). The REPLACE ban does not apply here: capture is off, and a
secondary conflict during replay can only remove a row whose own later
change is still ahead in the log, because the primary's upsert would have
raised on it. R1b's snapshot-under-load test checks this through table
digests. Every ship and pull carries the class's `schema_version`;
unequal versions are refused `409 schema_mismatch`, so two deployments must
run the same bundle (which §3 requires anyway).

**Park-and-resend.** A deposed primary finds the common prefix (the new
primary's `forced_from.seq`, or the `mismatch` tip it is told), copies every
local entry after it into `repl_quarantine`, imports a snapshot from the new
primary at its tip, becomes its replica, then re-sends each parked entry's
`cmds` in order through `POST /repl/:class/:name/resend` on the new primary,
which calls the same public RPC. Every resendable method is idempotent by
its key (an event `eid`, a `client_request_id`, a call id, a pack checksum),
so a command the node also re-sends on its own (`Gap` path) lands once.
Non-resendable commands are listed, not sent (above). Entries with no `cmds`
are derived state; they are dropped and the new
primary re-derives them (`onPromoted`). An object created on the deposed
primary after the deposition point exists there only; its creating command
(`createSession`, `registerObject`) carries the minted name, so the resend
creates the same name on the new primary, and the local orphan becomes a
replica of it. Commands of `ack=replicated` methods are never in a parked
entry with an acked outcome, because they were never acked (M0-4: 0 parked
claims).

### 1.4 Replication wire

All routes are `POST /repl/:class/:name/<op>` with `Authorization: Bearer
<ALETHIO_REPL_SECRET>` (one secret shared by the user's deployments,
compared by SHA-256 in constant time) and a JSON body, except snapshot pages,
which may be large and stream as JSON lines.

```ts
interface Tip { seq: number; epoch: Epoch; sha: string }
interface ShipBatch { set: SetId; from: CpId; schema: number; epoch: Epoch; prev: Tip; entries: ReplEntry[] }   // <= SHIP_MAX_ENTRIES, <= SHIP_MAX_BYTES (P0 row 15; 256 and 4 MiB unless P0 lowers them)
type ShipReply =
  | { ok: true; tip: Tip }
  | { ok: false; reason: "stale_epoch"; epoch: Epoch; primary: CpId }
  | { ok: false; reason: "mismatch"; tip: Tip }                 // receiver's tip; the sender backs up or snapshots
  | { ok: false; reason: "need_snapshot" }                      // receiver is fresh, or prev is before the sender's oldest entry
  | { ok: false; reason: "schema_mismatch"; schema: number }
interface PullRequest { set: SetId; from: CpId; schema: number; seen: Epoch; after: Tip; max_bytes: number }   // <= 4 MiB
type PullReply =
  | { ok: true; role: RoleView; entries: ReplEntry[]; tip: Tip; handoff_to: CpId | null }
  | { ok: false; reason: "mismatch" | "need_snapshot" | "schema_mismatch"; tip: Tip | null; schema: number | null }
interface RoleView { role: Role["role"]; epoch: Epoch; primary: CpId | null; tip: Tip }
interface SnapshotCursor { table: string; after: SqlJson[] }               // the last row's primary-key values, in key order
interface SnapshotRequest { set: SetId; from: CpId; schema: number; cursor: SnapshotCursor | null }
interface SnapshotPage { as_of: Tip; schema: number; table: string; rows: Record<string, SqlJson>[]
                         next: SnapshotCursor | null }                     // <= 1 MiB per page; as_of fixed at the first page
interface DigestReply { tip: Tip; tables: { table: string; rows: number; sha: string }[] }   // read-only; sha = SHA-256 over the JCS rows in key order, joined by "\n"
interface HelloRequest { probe: { cp: CpId; url: string }[] }                 // members the callee should try to reach
interface HelloReply { cp: CpId; index: CpIndex; url: string; schema: Record<ReplClass, number>; bundle_sha256: string
                      reached: { cp: CpId; url: string }[] }                 // which probes answered its own hello
interface AssumeRequest { set: SetId; from: CpId; tip: Tip; mode: "handoff" }          // push hand-off: the target becomes primary
interface ReleaseRequest { set: SetId; from: CpId; tip: Tip }                          // pull hand-off: the draining primary becomes replica
type HandoffReply = { ok: true; epoch: Epoch } | { ok: false; reason: "tip_moved" | "not_draining" | "stale_epoch"; tip: Tip }
interface ResendRequest { set: SetId; from: CpId; entry: { seq: number; epoch: Epoch }; cmd: ResendCmd }
type ResendReply = { ok: true; outcome: "applied" | "already_present" } | { ok: false; reason: "not_primary" | "not_resendable" | "rejected"; detail: string }
```

Every request names the sender's replication set (§1.2, "Replication set
identity"); a receiver attached to another set, or to none, answers
`409 wrong_set` and changes nothing.
`POST /repl/_/hello` answers `HelloReply` and is how links are measured: the
primary's `UserDO` calls it on the new member (a success is the link
primary→member) with every existing member in `probe`, and each `reached`
entry is a link member→that member; existing members are asked the same
about the new one.
`POST /repl/:class/:name/digest` answers `DigestReply`, computed only from
`SELECT`s; the e2e does not trust it alone (§6 computes digests itself).

A ship to a replica that has no such object yet answers `need_snapshot`, and
the sender pushes snapshot pages through `POST .../import` (the same
`SnapshotPage` shape) before shipping. Hand-off, both directions:

These are the per-object steps inside the user-wide fence, drain and assume
of §1.2:

- **Push** (link P→R, for example local to Cloudflare): P becomes
  `draining(R)`, ships to R's tip, calls `assume`; R checks its tip equals the
  one given, mints the next epoch, writes the `epoch` entry, answers the
  epoch; P becomes R's replica (and pulls, since it has the link P→R). R ships
  to P as soon as it has assumed, so its first ship can beat the reply: P holds
  a ship or import from R until its own `assume` call is answered and applied,
  else the higher epoch deposes P (park, re-snapshot) in the middle of its own
  hand-off.
- **Pull** (link R→P only, for example Cloudflare primary to local replica): P
  becomes `draining(R)`; R's next pull sees `handoff_to: R` and the tip, pulls
  to it, calls `release`; P checks nothing moved, becomes R's replica; R
  mints the epoch and writes its entry, then pushes it to P.

### 1.5 Replication API and `agentctl`

```ts
interface ReplicationStatus {
  self: CpEndpoint & { role: "primary" | "replica" | "draining" | "deposed" | "mixed" }  // UserDO's role; "mixed" while a hand-off moves objects
  primary: CpEndpoint | null
  epoch: Epoch                                      // UserDO's epoch
  deployments: { cp: CpMember; role: Role["role"] | "detached" | "unknown"; lag_entries: number; lagging_objects: number
                 last_contact_at: string | null; last_error: string | null }[]
  links: CpLink[]
  objects: number
  handoff: { to: CpId; phase: "fence" | "drain" | "assume"; started_at: string; remaining: number
             cancelling: boolean; waiting: HandoffWaiting[] } | null   // M5: every object the stage has not passed
  // The last hand-off this deployment ran as its source, kept after it ends.
  last_handoff: { to: CpId; phases: ("fence" | "drain" | "assume")[]; outcome: "assumed" | "cancelled"; started_at: string; ended_at: string
                  cancel: { cause: "requested" | "timeout"; phase: HandoffPhase; stalled_ms: number; waiting: HandoffWaiting[] } | null } | null
  force: { allowed: boolean; silent_ms: number; lag_entries: number; not_resendable: number }   // on the sync replica only: primary silent >= force_after_ms
  claims_paused: CpId | null                         // the sync replica, while it is unreachable
}
interface HandoffWaiting { name: ObjectName; last: string | null }   // M5: the reply or error of the stage's last call to it
interface ObjectReplState { name: ObjectName; class: ReplClass; role: Role["role"]; epoch: Epoch; tip: Tip
                            peers: { cp: CpId; acked: Tip | null; last_ok_at: string | null }[] }
interface ReplicateRequest { url: string; sync: boolean | null; client_request_id: string }    // the new deployment's public URL; sync null = sync if no member is
interface HandoffRequest { to: CpId; client_request_id: string }
interface ForceRequest { client_request_id: string; acknowledge_lag: number }   // must equal force.lag_entries as last shown
```

`UserDO` drives every user-level operation over its `objects` registry (the
only list of DO names, since DOs cannot be enumerated), eight objects in
flight at a time. Replicate bootstraps every object, `UserDO` first so the
target learns the registry. Hand-off follows §1.2's fence, drain and assume.
Force promotes every object on the sync replica, `UserDO` first (the force
is the point of no return, and the replica is read-only until then, so
order inside it does not matter for safety). Orchestration runs from
`UserDO`'s alarm in steps of at most 40 DO calls per alarm invocation, to
stay under the subrequest limit P0 row 14 records. Lag per object is reported to `UserDO` by each
object's shipping or pulling loop at most once a second, into a
`repl_progress(name, tip, peer, acked, at)` table, so status needs no fan-out.
`force.allowed` is true on the sync replica whose `UserDO` has heard nothing
from the primary for `ALETHIO_FORCE_AFTER_MS` (default 30 000; the e2e sets
10 000).

`agentctl` (`packages/agentctl`, TypeScript, run as `node
packages/agentctl/src/main.ts`; its `package.json` declares no dependencies.
It runs the `wrangler` binary already installed for `apps/control-plane`
(`apps/control-plane/node_modules/.bin/wrangler`, the 4.157.0 catalog pin)
as a child process, and it reaches Cloudflare through `HTTPS_PROXY` per P0):

```
agentctl login     --cp <url> --code-stdin                       pairs as a device; token in --state (default ~/.config/alethio/agentctl.json, 0600)
agentctl deploy cloudflare --name alethio-dev --cp-id cf --cp-index 2 --repl-secret-stdin --seal-key-stdin
                   [--bootstrap-codes-file f] [--allow-wipe-for <minutes>]
                                                                 wrangler deploy of apps/control-plane/dist/worker.js unchanged, vars by --var, secrets by `wrangler secret put`;
                                                                 without --allow-wipe-for it deploys ALETHIO_WIPE_UNTIL empty
agentctl status    --cp <url> [--objects]                        ReplicationStatus, and ObjectReplState pages
agentctl replicate --from <url> --to <url> [--sync|--async] [--refresh-links]
                                                                 measures links, registers the deployment, starts bootstrap and shipping, waits until lag is 0
agentctl promote   --to <cp> --cp <url> [--force --acknowledge-lag n]   hand-off (run against the primary) or force (run against the sync replica)
agentctl migrate   --from <url> --to <url>                       replicate --sync, wait for lag 0, then promote --to; prints the write pause per object
agentctl digest    --cp <url> --repl-secret-stdin [--object <name>]     DigestReply per registered object
agentctl wipe      --cp <url> --repl-secret-stdin                deletes every registered object's storage and alarm; only while now < ALETHIO_WIPE_UNTIL
```

**Wipe is time-boxed.** `/admin/wipe` answers 404 unless the binding
`ALETHIO_WIPE_UNTIL` holds an ISO time in the future. `--allow-wipe-for 120`
sets it to deploy time plus 120 minutes. Scenario Z redeploys `alethio-dev`
without the flag and asserts `/admin/wipe` answers 404, so the real dev
Worker never keeps a live destructive endpoint, and a run that crashes
before Z leaves one that expires by itself.

**Same bundle.** `agentctl deploy` uploads `apps/control-plane/dist/worker.js`
as built for local workerd (`no_bundle`), with `--name alethio-dev`, and
Cloudflare-only settings as flags (M0-2). The e2e compares the SHA-256 of the
module Cloudflare serves back (**[P0]**: which API returns it byte for byte)
with the local file. `alethio-dev` does not exist yet (fact table), so the
first deploy creates it and applies `v1` to `v4` in order; P0 re-reads the
script settings and records its classes and `migration_tag` before and after
R5's first deploy. If P0 finds `alethio-dev` already exists with a tag other
than `v3` or `v4`, P0 stops: the migration list would not match.

### 1.6 Nodes, capabilities and placement

```ts
interface NodeCapabilities { /* M3 */ workspaces?: WorkspaceInfo[] }   // absent (M3 hello) = [{ provider: "git-worktree", ready: true, detail: null }]
interface WorkspaceInfo { provider: WorkspaceProviderId; ready: boolean; detail: string | null }   // detail: image digest, or why not ready
interface NodeView {
  node: NodeId; name: string; online: boolean; last_seen: string; cp: CpId | null   // the deployment the node is linked to
  capabilities: NodeCapabilities; live_sessions: number; max_live_sessions: number | null
  agents: { session: SessionId; name: AgentName | null; root: SessionId | null; state: SessionState }[]
}
interface CreateSessionRequest { /* M3 */
  node: NodeId | null                 // M4: null = place by capability (§1.6 rules); an M1 to M3 body always names one
  nodes?: NodeId[] | "any" | null     // the tree's machine allow-list; absent or null = [the root's node]
  on_offline?: OnOffline | null       // absent or null = "wait"
  move_after_ms?: number | null       // >= 10_000, <= 3_600_000; default 60_000
}
interface SpawnArgs { /* M3, in tools.ts */ node: NodeTarget | null }   // null = "same"
interface PlacementPayload {           // event `placement`, control plane only
  node: NodeId; previous: NodeId | null
  reason: "requested" | "same_as_spawner" | "capability" | "moved_offline"
  need: { harness: HarnessId; model: string; provider: WorkspaceProviderId }
  candidates: { node: NodeId; name: string; eligible: boolean
                why: null | "harness_missing" | "harness_not_ready" | "workspace_missing"
                           | "workspace_not_ready" | "busy" | "not_allowed" | "offline" }[]
}
```

A node-bound workspace (`node_local`, `container`, `dolt`) pins its node:
`node` null takes the workspace's node, and a different `node` is 400
`bad_request`. Only a `remote` workspace leaves the choice to placement.

Node names become unique per user at enrollment (`409 name_taken`); M1 to M3
data with duplicate names stays, and a `node` argument naming a duplicated
name is `invalid`.

Placement is one pure function in `placement.ts`, tested by table:

```ts
function place(need: { harness: HarnessId; model: string; provider: WorkspaceProviderId; pinned: NodeId | null
                       spawner: NodeId | null; allowed: NodeId[] | "any"; exclude: NodeId[] },
               nodes: NodeRow[]): { ok: true; node: NodeId; reason: PlacementPayload["reason"]; candidates }
                                | { ok: false; error: "no_capable_node" | "not_allowed"; candidates }
```

`need.model` is recorded for the user to read and plays no part in
eligibility: `NodeCapabilities` lists harnesses, not models, and every node
reaches its models through its own gateway. Rules, first match: a pinned node that is capable and allowed (online or not;
offline queues); the spawner's node if capable, allowed and online; the
capable, allowed, online node with the fewest live sessions (ties by name);
the capable, allowed, offline node seen most recently (queues); otherwise
`no_capable_node`. `UserDO` keeps a `nodes` projection (`node, name, caps,
online, cp, last_seen, live_sessions`), written by `NodeDO` on `hello`,
close, and session start and end, so placement reads one table.

**Tree machine allow-list.** §10 lists "cross-node spawn" as an approval
class. M4 realizes it as a tree-level opt-in fixed at the root, like the
approval floor: `CreateSessionRequest.nodes` (default: only the root's node).
A spawn placed outside it is refused `not_allowed`. The PWA's New task has
"Let agents use my other machines".

**Cross-node spawns need a shared remote.** A spawner whose workspace is on a
node (`node_local`, `session_fork`, `session_share`, `container`, `dolt`) can
spawn only on its own node; elsewhere is `not_allowed` ("this workspace is
not on a shared remote"). A spawner whose workspace is `remote` (the `repo`
provider) can spawn anywhere in its allow-list with workspace `fork`: before
forwarding the spawn, the spawner's node snapshots its worktree with M3's
fork logic (temporary index, M3's exclusions, trailers), then runs the
secret gate over every file the snapshot adds or changes against the
spawn's base: the patterns in `packages/protocol/data/secret-patterns.json`
and the node's exact secret set (session tokens included). A hit refuses the
spawn with `fork_secret` naming the path and pushes nothing. Otherwise it
pushes the snapshot to `refs/heads/alethio/<spawner ulid>/snap/<call
id>`, and the `coord` frame carries `fork: { repo, base }` outside the
model-supplied arguments, so a model cannot name a base. The child's
workspace is `remote { repo, base }` on whichever node placement picks.
`share` across nodes is `invalid`.

**Offline queue and move.** A session placed on an offline node stays
`queued`; its start job waits in the node's `NodeDO` delivery table (M1).
With `on_offline: "move"`, `SessionDO`'s alarm re-places it after
`move_after_ms` if the node is still offline, the start job was never sent on
any link (delivery cursor 0, nothing in flight), and its workspace is
node-independent (`remote`); it writes a `placement` event with reason
`moved_offline` and updates `UserDO`'s summary. A node-bound workspace never
moves; its session waits. A node that comes back never sees a moved session,
because `NodeDO` delivers only sessions whose summary names it.

### 1.7 Workspaces

```ts
type RepoRef = /* M1 to M3: node_local, session_fork, session_share */
  | { provider: "remote"; repo: RepoName; base: GitRef | Sha1 }   // repo provider: clone from RepoDO; no node, it can run anywhere
  | { provider: "container"; node: NodeId; name: string }          // a node_local repo, the agent's harness in its own container
  | { provider: "dolt"; node: NodeId; db: DoltDb }                 // a Dolt database on the node; branch alethio/<ulid>
// RepoRef.node() becomes Option<NodeId>: None only for remote.
const PROVIDER_OF = { node_local: "git-worktree", session_fork: "git-worktree", session_share: "git-worktree",
                      remote: "repo", container: "container", dolt: "dolt" } as const
interface Checkpoint { /* M1 */
  vcs?: "git" | "dolt"                                     // absent = git; commit and parent are DoltHash when dolt
  pushed?: { repo: RepoName; ref: GitRef; commit: Sha1 } | null   // the repo provider pushed this commit
}
```

| Provider | `prepare` | Harness runs | `checkpoint` (turn end) | `discard` | Advertised when |
|---|---|---|---|---|---|
| `git-worktree` | M1 to M3 unchanged | on the host | M1 to M3 commit with trailers | worktree removed | always |
| `repo` | `git clone` from the remote at `base` through the node's git endpoint; branch `alethio/<ulid>`; `origin` is the node's loopback git URL with no credentials in it; the worktree's local config sets a credential helper for that URL that prints `username=alethio` and `password=$ALETHIO_GIT_TOKEN` from the harness's environment | on the host | commit with trailers, then the node pushes `alethio/<ulid>` (node credential) and records `pushed` | worktree removed; the branch stays in `RepoDO` | the node is linked (it can reach `/git`) |
| `container` | a `git-worktree` worktree on the host | the node runs `docker run --rm -i --network host --user <node uid>:<gid> --name alethio-<ulid>` of the pinned image, with the worktree, the session home and the harness install mounted at their host paths (the install read-only), the env allowlist, and the harness command unchanged. The image has no `docker` CLI, and neither the Docker socket nor any directory holding it is mounted | as `git-worktree` (on the host) | `docker rm -f`, worktree removed | `docker` answers for the node and `--container-image` is present locally (`docker image inspect`) |
| `dolt` | `<work root>/dolt/<db>` initialized on first use (`dolt init`), branch `alethio/<ulid>` checked out in a per-session clone; the `dolt` binary (copied out of the pinned image once by `alethio-node dolt install`, its SHA-256 in `images.json`, kept at `<data>/bin/dolt`) is copied into the clone at `.alethio-dolt/libexec/dolt` (SHA-256 checked) behind a wrapper at `.alethio-dolt/bin/dolt` that appends each call's binary path and SHA-256 to `.alethio-dolt/invocations.log`; `.alethio-dolt/bin` is prepended to the harness's `PATH`. The clone, not the session home, because the workspace is the one path every harness sandbox shows the agent (dsh's bwrap puts a tmpfs on `/tmp`); a copy, not a link, because a sandboxed agent may write its workspace and the node runs `<data>/bin/dolt` unsandboxed | on the host | `dolt add -A`, `dolt commit` with the trailers in the message; `vcs: "dolt"` | clone removed; the branch stays in the database | `<data>/bin/dolt` exists with the pinned SHA-256 (no Docker needed at run time) |

Git and Dolt both run as the node's user. No provider puts a Docker CLI on
an agent's `PATH` or a Docker socket in its reach. **[P0]** settles which
harnesses run inside the container image with those mounts, and how the
container's harness is bound to its session for peer binding (§1.12,
`PeerGroup`).

**What the container provider isolates, honestly.** A container agent has
its own mount namespace (it sees only the worktree, its session home and the
read-only harness install) and its own pid namespace. It shares the host
network, so it can reach every loopback service, and it runs as the node's
uid, so files it can see it can change as the node's user could. It is not a
security boundary against a hostile agent; it is a filesystem and process
boundary. Host-provider agents (`git-worktree`, `repo`, `dolt`) run as the
node's user, so, as since M2 (README "an agent running as your user can read
`node.sqlite`"), they can do whatever that user can, Docker included if that
user can use Docker. The README tells users who enable `container` to run the
node under a user whose Docker access they accept, and §3 says so.

**Git goes through the node, like model calls.** The node's loopback server
gains `/git/<repo>/(info/refs|git-upload-pack|git-receive-pack)`, accepting
`Basic alethio:<session token>` (peer-bound as in M3). It forwards to
`<cp>/git/<repo>/a/<session ulid>/...` with the node's own bearer, streaming
both ways. So the control-plane credential never enters a worktree, the
pusher segment is fixed by the node from the token (an agent cannot push as
another session), and a revoked token stops the agent's git at once. The
token is never in a URL or in `.git/config`, so `git remote -v`, a failed
push's message and `git config -l` cannot print it; it is also in the
redactor's exact-match set from `Tokens::mint` on (M3), which N2's test
checks by running those three commands as the agent and grepping the stored
events.

### 1.8 The repo remote (`RepoDO`, TypeScript only)

`RepoDO` named `repo:default:<repo>`, registered in `UserDO.objects`, created
by `PUT /api/repos/:name` or `alethio-node repo push` (the node-side import
M0-5 recommends for big first imports).

```sql
CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)                -- trunk ("main"), mirror (JSON or null), limits
CREATE TABLE packs(id TEXT PRIMARY KEY, bytes INTEGER, objects INTEGER, level INTEGER, created_at TEXT,
  entries BLOB, covered_by TEXT)                                       -- id = pack checksum hex; entries = the per-entry table
CREATE TABLE pack_chunks(pack TEXT, n INTEGER, data BLOB, PRIMARY KEY (pack, n))   -- 256 KiB each (CF rows <= 2 MB, hex in the log)
CREATE TABLE refs(name TEXT PRIMARY KEY, tip TEXT, version INTEGER)
CREATE TABLE ref_versions(id INTEGER PRIMARY KEY, ref TEXT, old TEXT, new TEXT, pack TEXT, pusher TEXT, at TEXT)
CREATE TABLE version_deps(version INTEGER, dep INTEGER, PRIMARY KEY (version, dep))
CREATE TABLE commits(sha TEXT PRIMARY KEY, pack TEXT)
CREATE TABLE commit_parents(sha TEXT, n INTEGER, parent TEXT, PRIMARY KEY (sha, n))
CREATE TABLE pack_objects(pack TEXT, sha TEXT, type INTEGER, PRIMARY KEY (pack, sha))
```

- **URLs.** `/git/<repo>/a/<pusher>/info/refs?service=...`, `git-upload-pack`,
  `git-receive-pack`, node bearer only. `<pusher>` is a session ulid.
  Correction: the control plane checks the pusher against the calling node, and
  only `import` moves trunk, against the two bullets below
  (`ARCHITECTURE.md` §7.2, `REMOTE-MACHINES-PLAN.md` §1.3).
- **Push advertisement:** `refs/heads/<trunk>`, `refs/heads/alethio/<pusher>`
  and `refs/heads/alethio/<pusher>/*` (M0-5). A push may update only those
  refs. Trunk moves only by fast-forward through the CAS; a branch in the
  pusher's namespace may also be forced or deleted, because it is advertised.
- **CAS** in one `transactionSync` (M0-5): an advertised ref's old value
  must equal the tip; ref versions and their dependencies as M0-5.
- **Pushes are never re-sent by the control plane.** A pack's chunks are
  already rows in the log, and a pack does not fit a 1 MiB command. A push
  a deposed primary acked is parked as `not_resendable`; the git client
  redoes it. For agent branches the node does this itself: on `moved` with
  reason `force` it re-pushes `alethio/<ulid>` of every live `repo` session
  (git sends whatever the new primary lacks, and the CAS takes it as a
  fast-forward or refuses it). A human's lost trunk push shows in the
  Replication view's re-issue list.
- **Limits** (closes part of M0-5's "validation skipped"): a pushed pack at
  most `PACK_MAX_BYTES`, any inflated object at most `OBJECT_MAX_BYTES`,
  total inflated bytes at most 8 times the pack. Thin packs refused. Over a
  limit is `unpack error <reason>` in `report-status`, and nothing is
  stored; a pack over `PACK_MAX_BYTES` reads `unpack error pack over <n>
  MiB; import with alethio-node repo push`. Both limits are U0 data set from
  P0 row 13, which indexes real packs inside a DO on Cloudflare (the 128 MB
  isolate, and the CPU limit of the account's plan) because local workerd
  has neither cap. The default if P0 measures nothing better is 16 MiB pack,
  8 MiB object. G1a's over-limit test pushes `PACK_MAX_BYTES + 1 MiB`.
- **Large imports.** `alethio-node repo push` never sends one pack over the
  limit: it pushes the history in commit batches (oldest first, each a
  separate push of an intermediate ref under `alethio/import/*`, then trunk)
  sized so each pack stays under `PACK_MAX_BYTES`, and refuses a single
  object over `OBJECT_MAX_BYTES` with `object <sha> is <n> MiB; the repo
  remote takes at most <m>`.
- **Fetch:** upload-pack advertises every ref; `planFetch` and the splice as
  M0-5; covers (below) replace the packs they cover in a plan.
- **Compaction alarm:** when more than 8 level-0 packs are uncovered, splice
  them (no inflation) into one level-1 cover pack, set `covered_by`, then
  delete the chunks of covered packs. Packs referenced by no ref version
  (race losers) are deleted after 10 minutes.
- **Mirror (config-ready):** `settings.mirror = { url, branch: trunk }`. When
  trunk moves, `RepoDO` enqueues a `mirror_push { repo, url, ref, commit }`
  job for one node that advertises the feature `mirror` (it holds the node
  secret `github/token`). The node fetches the commit through its git
  endpoint and pushes it to `url` with the token as an `http.extraHeader`.
  Who may set it: only the human, through `PUT /api/repos/:name` with a
  device cookie on the primary; no MCP tool or agent path writes
  `settings`. What it may be: `https://github.com/<owner>/<repo>.git` and
  nothing else, checked by the control plane at `PUT` and again by the node
  before it attaches the token (so a compromised control plane cannot
  point the token at another host). The node refuses redirects. Tests use a
  local bare repository through `file://`, accepted only by a node started
  with `--mirror-allow-file`, which sends no token header to it. GitHub
  itself is untested.
- **Blob store.** Packs live in `pack_chunks` on every target. **[P0]** tries
  to create an R2 bucket; the observed answer is "Please enable R2" (10042),
  and the README records it. If P0 creates a bucket after all, see §5's R2
  row.

### 1.9 Sources and work items

```ts
type RegistryItem = /* M3 kinds */
  | { kind: "github_source"; name: SourceName
      repo: string                                   // "owner/name", exact match with repository.full_name
      events: ("issue_comment" | "pull_request_review_comment")[]
      trigger: string                                // a comment must start with it, e.g. "/alethio"; 1..32 bytes
      allow_authors: string[] }                      // GitHub logins; [] lets nobody in
interface WorkItem {
  id: WorkItemId; source: SourceName; event: "issue_comment" | "pull_request_review_comment"
  repo: string; number: number; title: string; url: string        // the comment's html_url
  author: string; body: string                                   // the comment body after the trigger, <= 16 KiB
  delivery: string; created_at: string; state: "open" | "dismissed"
}
type WebhookOutcome =
  | { accepted: true; work_item: WorkItemId }
  | { accepted: false; ignored: "event" | "action" | "repo" | "trigger" | "author" | "duplicate" }
```

`POST /hooks/github/:source` verifies `X-Hub-Signature-256` (HMAC-SHA256 of
the raw body, constant-time compare) before parsing anything; then `202` with
the outcome. Only `action: "created"` counts. `X-GitHub-Delivery` is stored,
so a replay of a delivery is `duplicate` and creates nothing. A webhook opens
a work item and never starts a session; the human taps **Start** in the PWA,
which pre-fills New task with the body. The HMAC secret is minted by the
control plane (`POST /api/sources/:name/secret`, shown once) and stored in
`UserDO.source_secrets` sealed: AES-256-GCM under a key derived by HKDF-SHA256
(info `alethio source secret v1`) from the binding `ALETHIO_SEAL_KEY`, with
a random 96-bit nonce per secret. Every deployment of the user gets the same
`ALETHIO_SEAL_KEY` (a `wrangler secret` on Cloudflare, `fromEnvironment` in
`workerd.capnp`, an environment variable for Celld), so a replica that is
promoted can still verify webhooks. So no deployment's storage, and no file
of local workerd's SQLite, holds the secret in the clear, and scenario Z
scans those files with no exclusion.

### 1.10 Events, frames and jobs

```ts
type EventType = /* M3 */ | "placement"         // control plane only (§1.6)
interface EpochMarker { epoch: Epoch; primary: string        // M1; M4 writes the CpId
  mode?: "initial" | "handoff" | "force"; previous?: Epoch | null }   // absent in M1 to M3 events
type CpToNode = /* M3 */
  | { t: "welcome"; /* M1 */ cp?: CpId; endpoints?: CpEndpoint[] }   // sent to a node whose hello names feature "endpoints"; public URLs only
  | { t: "moved"; to: CpId; reason: "handoff" | "force" | "replica" }  // then close 4409
  | { t: "budget_grant"; root: SessionId; lease: BudgetLease }        // §1.13 (f); only to a node whose hello names feature "leases"
type NodeToCp = /* M3 */
  | { t: "coord"; /* M3 */ fork?: { repo: RepoName; base: Sha1 } | null }
  | { t: "budget_lease"; root: SessionId; want: Budget; held: Budget; spent: Budget }   // ask for more, report what it holds and spent
interface Budget { tokens: number; nanousd: number }
interface BudgetLease { grant: Budget; total_granted: Budget; lease_id: string }   // total_granted: this node's lifetime grant for the tree
type Job = /* M3 */
  | { kind: "mirror_push"; repo: RepoName; url: string; ref: GitRef; commit: Sha1 }   // only to a node with feature "mirror"
```

A replica's `/node/connect` accepts the upgrade, sends `moved` and closes
with 4409 (M3 nodes get the close only). A deposed or drained primary does
the same to every open node link. The node keeps a per-deployment URL map
(`cps` table in `node.sqlite`): the enrollment URL for the deployment it
enrolled with, and `welcome.endpoints` for the others, never overwriting an
existing entry, because the same deployment can have a different URL from
inside node 2's network. `alethio-node endpoints set <cp> <url>` edits it.
The node reconnects to `moved.to` first, then to the others by last success.

**Node failover when the primary is gone for good.** `moved` comes from the
deployment that lost the role, so a primary that is dead never sends it.
The node therefore also switches on its own: when its current deployment
has refused or dropped every connect attempt for `--cp-failover-ms`
(default 60 000; the e2e sets 10 000), it tries the other deployments in its
`cps` order. A replica answers `moved { to: <its primary>, reason: "replica"
}`, which sends the node back where it was; a deployment that has been
force-promoted is primary and accepts. Attempts back off from 250 ms to
5 s. This is distinct from the control plane's `ALETHIO_LIVENESS_MS` (M1,
default 45 000), which only decides when a silent node shows offline. N5
tests it with a primary that is SIGKILLed and never comes back.

The allow-list (`allow.ts`): `placement` and `epoch` are control-plane-only
(M3 already forbids `epoch` from nodes).

### 1.11 API changes

| Method and path | Auth | Body | Returns |
|---|---|---|---|
| `GET /api/replication` | cookie | none | `ReplicationStatus`; served by replicas too |
| `GET /api/replication/objects?after=&limit=` | cookie | none | `ObjectReplState[]` pages |
| `POST /api/replication/deployments` | cookie, `Origin`, primary | `ReplicateRequest` | `{ deployment: CpMember; links: CpLink[]; objects: number }`; 409 `no_route`, `already_member`, `index_taken`, `identity_mismatch`; idempotent |
| `POST /api/replication/sync` | cookie, `Origin`, primary | `{ cp: CpId }` | `ReplicationStatus`; makes that member the sync replica |
| `POST /api/replication/handoff` | cookie, `Origin`, primary | `HandoffRequest` | `ReplicationStatus`; idempotent |
| `POST /api/replication/force` | cookie, `Origin`, sync replica | `ForceRequest` | `ReplicationStatus`; 409 `primary_reachable`, `lag_changed`, `not_sync` |
| `POST /repl/_/hello` | repl secret | none | `HelloReply` |
| `POST /repl/:class/:name/{ship,pull,snapshot,import,assume,release,resend,digest,role}` | repl secret | §1.4 | §1.4 |
| `POST /admin/wipe` | repl secret, only while now < `ALETHIO_WIPE_UNTIL` | none | `{ deleted: n }`; 404 otherwise |
| `GET /api/nodes` | cookie | none | `NodeView[]` (M1 `NodeSummary` fields kept) |
| `POST /api/me/links` | cookie, `Origin`, primary or replica | `{ cp: CpId }` (a member) | `{ link: "<member url>/#login=<ticket>", expires_at }` |
| `POST /api/login` | none, `Origin` | `{ ticket: string }` | `204` with `Set-Cookie`; see "Login links" below. 401 `expired`, `used`, `wrong_deployment`, `revoked` |
| `GET /api/work-items` | cookie | none | `WorkItem[]`, newest first |
| `POST /api/work-items/:id/dismiss` | cookie, `Origin`, primary | none | `WorkItem` |
| `POST /api/sources/:name/secret` | cookie, `Origin`, primary | none | `{ secret }`, shown once |
| `POST /hooks/github/:source` | HMAC | raw GitHub JSON, <= 1 MiB | `202 WebhookOutcome`; 401; 404; 413 |
| `PUT /api/repos/:name` | cookie, `Origin`, primary | `{ trunk?: string; mirror?: { url } \| null }` | `{ repo, trunk, refs }` |
| `GET /api/repos`, `GET /api/repos/:name/refs` | cookie | none | names with trunk tips; refs |
| `/git/:repo/a/:pusher/...` | node bearer | git smart HTTP v0 | §1.8 |

**Login links.** A login ticket is `base64url(JCS({ v: 1, device, cp, exp,
nonce }))` plus `.` plus its HMAC-SHA256 under a key derived by HKDF from
`ALETHIO_SEAL_KEY` (info `alethio login link v1`). `exp` is 120 s after
minting; `cp` is the one deployment it opens; `nonce` is 16 random bytes.
Minting writes nothing, so a replica mints too. `/api/login` checks the
HMAC, `exp`, that `cp` is this deployment's `ALETHIO_CP_ID`, and that the
device is in the replicated `devices` table and not revoked; then it
inserts `nonce` into `login_nonces(nonce PRIMARY KEY, exp)`, a
deployment-local table (not captured, so the insert is legal on a replica),
and a second use of the same ticket is 401 `used`. An alarm deletes nonces
past `exp`. The cookie it sets is the same stateless form with `exp` 30
days and info `alethio cookie v1`, checked the same way plus the device
revocation on each request. So a link is single-use, lives two minutes, opens
one deployment, and leaves nothing valid in browser history. C3 tests
expiry, reuse, another deployment, and revocation.

`ApiError` gains `read_only { primary: CpEndpoint | null }` (409),
`draining { retry_after_ms }` (503) and `unknown_outcome` (503). The route
table in `index.ts` gains a `writes` column, and one check answers every
writing route on a non-primary deployment with `read_only`; there is no
per-route condition. Reads that write as a side effect (`last_seen`) skip the
write on a replica.

### 1.12 Node-local shapes (Rust only)

```rust
pub trait WorkspaceProvider: Send + Sync {
    fn id(&self) -> WorkspaceProviderId;
    fn probe(&self) -> WorkspaceInfo;                                         // for hello
    fn prepare(&self, req: &PrepareReq) -> Result<Prepared, WsError>;        // create, fork, clone
    fn launch(&self, prepared: &Prepared, cmd: LaunchCmd) -> Launch;         // host providers: identity; container: docker run
    fn checkpoint(&self, store: &Store, end: TurnEnd) -> Result<Option<Checkpoint>, WsError>;
    fn discard(&self, prepared: &Prepared) -> Result<(), WsError>;
    fn fork_base(&self, prepared: &Prepared, call: &HubCallId) -> Result<Option<ForkBase>, WsError> { Ok(None) }
}   // fork_base: only `repo` overrides it (snapshot, push snap/<call>, return { repo, base }); §1.6
pub struct Providers(BTreeMap<WorkspaceProviderId, Arc<dyn WorkspaceProvider>>);   // lookup by PROVIDER_OF, no match arms elsewhere
pub struct Launch { pub cmd: LaunchCmd, pub group: PeerGroup }
pub enum PeerGroup { OwnPgid, Container { name: String, pidns: u64, cgroup: Option<String> } }
// Container: a peer belongs to the session when its /proc/<pid>/ns/pid inode equals the container init's
// (docker inspect .State.Pid), and, when P0 found cgroup paths usable, its /proc/<pid>/cgroup path names the
// container id too. Neither depends on process groups, so a harness child that calls setsid stays bound.
pub struct Reservation { session: SessionId, tokens: u64, nanousd: u64 }    // carry-over (f), §1.13
pub struct TreeLeases { /* per root: granted, reserved, spent; refilled by budget_lease */ }   // §1.13 (f)
pub struct CpUrls { /* node.sqlite cps(cp, url, source, last_ok_at) */ }
```

New node flags: `--container-image <ref>` (enroll and serve), `--features
mirror`, `--mirror-allow-file` (tests only), `--cp-failover-ms <n>`, and the
subcommand `alethio-node dolt install --from-image <ref>`, which copies
`/usr/local/bin/dolt` out of the pinned image with `docker create` and
`docker cp`, checks its SHA-256 against `images.json`, and removes the
temporary container. The connector honours `HTTPS_PROXY` and
`NO_PROXY` for `wss://` and `https://` through an HTTP `CONNECT` tunnel, and
trusts the roots in `SSL_CERT_FILE` (the proxy's CA here).

### 1.13 Carry-overs

- **(a) Pairing ticket.** `mintCode` also mints a ticket (32 random bytes,
  SHA-256 stored with the code) and returns `link: "#pair=<code>.<ticket>"`. A
  claim carrying a valid ticket for its code goes to a ticket lane (FIFO, at
  most 8) that the gate serves before the shared queue each round, so a flood
  on the shared source never delays it by more than one hash. A wrong ticket
  is an ordinary ticketless claim.
- **(b)** `a2aCreate` writes the `sessions`, `create_requests` and `a2a_tasks`
  rows in one synchronous block with no `await` between them.
- **(c)** `agents__inbox` `wait_for` names the parent, an own child or a roster
  member; anything else is `not_allowed`.
- **(d)** `a2a_reply` is accepted only when `out` is an `a2a_out` message of the
  same session that has no reply yet, on the session's own node link.
- **(e)** `createSession` inserts its `create_requests` row before its first
  `await`, and a second request with the same id waits on an in-memory
  single-flight map and returns the same session.
- **(f)** The gateway reserves before forwarding: `tokens = ceil(body_bytes /
  2) + max_tokens` and `nanousd = price(that)`; a call whose reservation plus
  open reservations plus spend exceeds the cap is `rejected_budget`; the
  actual cost replaces the reservation when the call ends. That makes one
  node's spend hard. A tree on two nodes needs more, because each node sees
  the other's spend only late through `swarm_acked`. So the tree cap is
  split into **leases** owned by `SwarmDO`: a node may reserve for a tree
  only out of the lease `SwarmDO` granted it for that root. `SwarmDO`
  grants `min(want, (cap - total granted + total returned) / 2)` and never
  grants past the cap, so the sum of every node's leases never exceeds the
  tree cap, and a node's spend never exceeds its lease. A node asks for a
  lease of a quarter of the remaining cap when it starts the tree's first
  session there and refills when its lease drops below one call's
  reservation; it returns the unused part when its last session of the tree
  ends. A node whose `budget_lease` gets no answer (link down) keeps
  spending only what it holds. The per-child budget stays node-local
  (a child runs on one node). Hard cap holds for any number of nodes; the
  cost is one round trip per refill, and a lease stranded on an offline node
  is unavailable to the others until that node returns or the tree ends.
- **(g)** `serve` reloads secret values within 2 s of `secrets set` (it polls
  `PRAGMA data_version`) and feeds new values to the redactor.
- **(h)** `secret-scan.sh` skips paths that do not exist before it calls grep,
  and prints nothing on stderr for them.

## 2. Repository layout delta

```
Cargo.toml                       tokio-tungstenite gains the rustls native-roots feature (same =0.30.0), per P0
pnpm-workspace.yaml              + packages/agentctl
packages/protocol/rust/src/
  replication.rs                 CpId, CpIndex, CpEndpoint, Role, RoleView, Tip, ReplEntry, RowChange, SqlJson, ResendCmd,
                                 EpochEntryBody, ShipBatch/Reply, PullRequest/Reply, SnapshotRequest/Page, Assume/Release/
                                 HandoffReply, ResendRequest/Reply, ReplicationStatus, ObjectReplState, Replicate/Handoff/ForceRequest
  sources.rs                     SourceName, WorkItemId, WorkItem, WebhookOutcome, the github_source registry item
  event.rs  frames.rs  api.rs  registry.rs  ids.rs   the §1 additions (RepoRef, Checkpoint, WorkspaceInfo, PlacementPayload,
                                 EpochMarker fields, welcome/moved/coord fork/mirror_push, NodeView, CreateSessionRequest, ApiError)
packages/protocol/ts/src/        generated/*, parse.ts, session.ts (placement and epoch blocks, checkpoint vcs and pushed)
packages/protocol/fixtures/      valid and invalid fixtures per new variant
packages/agentctl/               package.json (coordinator), src/{main,cmd-*,client,proxy}.ts, test/*.test.ts
apps/control-plane/
  src/repl/                      classes.ts (LOCAL_TABLES, LOG_TABLES, RESENDABLE, NON_RESENDABLE, ACK_REPLICATED, onPromoted),
                                 capture.ts (triggers or, in fallback mode, note() and table copies; cut, chain sha, apply),
                                 jcs.ts (RFC 8785), digest.ts, snapshot.ts (key-order cursors), role.ts (pure state machine), sim.ts (seeded simulation),
                                 transport.ts (ship, pull, import), promote.ts (hand-off, force, deposed path), orchestrate.ts
                                 (UserDO-side, all objects), routes.ts (/repl/*, /admin/wipe, /api/replication*), outbound.ts
  src/git/                       pktline.ts, indexer.ts (lean, node:zlib), splice.ts, receive.ts, upload.ts, plan.ts,
                                 compact.ts, routes.ts (/git/*, /api/repos*)
  src/repo-do.ts                 RepoDO
  src/placement.ts  sources.ts   pure placement; webhook verification and work items
  src/{user,session,node,swarm,board,topic,registry}-do.ts   U3 hooks; C's business changes
  src/index.ts                   route table `writes` column, read-only check, new routes
  wrangler.jsonc                 migration v4: new_sqlite_classes ["RepoDO"]; compatibility_flags ["nodejs_compat"]
  workerd.capnp                  RepoDO namespace, compatibility flag, the new bindings, globalOutbound network (P0 row 12)
  test/{repl-capture,repl-apply,repl-sim,repl-pair,repl-promote,repl-orchestrate,m3-upgrade,git-index,git-receive,git-conformance,repo-compact,placement,offline,lease,
        sources,links,carry}.test.ts
apps/node/
  src/workspace/{mod,git_worktree,repo,container,dolt}.rs   the provider registry (workspace.rs becomes mod.rs + git_worktree.rs)
  src/gitproxy.rs  cps.rs                                   the loopback /git endpoint; the per-deployment URL map
  src/connector.rs  gateway/limits.rs  secrets.rs  hub/native.rs  supervisor.rs  main.rs  local_http.rs  peer.rs
  src/gateway/leases.rs                                     TreeLeases, carry-over (f) across nodes
  tests/{providers,repo,container,dolt,cps,proxy,reserve,leases,secret_refresh}.rs
apps/web/src/views/Machines.tsx  Replication.tsx  Inbox.tsx   + Tree.tsx, Session.tsx, NewTask.tsx, Settings.tsx, SessionList.tsx
scripts/
  egress-relay.mjs               sandbox egress for local workerd: /<encoded https URL> → the URL through HTTPS_PROXY
  e2e/images.json                every Docker image the repo runs, by digest, and the SHA-256 of the dolt binary taken from its image
  e2e/node2/Dockerfile           node 2: the pinned base, the release binary, the deployed harness tree
  e2e/forward.mjs                CONNECT-only forwarder on the bridge address to the session proxy (node 2's only egress); allows
                                 exactly api.deepseek.com:443 and the alethio-dev workers.dev host:443, answers 403 to anything else
  e2e/writer.mjs                 the deterministic load writer: MCP calls as a session's agent over the trusted-pid path (§6)
  e2e/digest.mjs                 independent table digests from SQLite files (node:sqlite) and from snapshot pages
  e2e/github/issue_comment.json  pull_request_review_comment.json   sample payloads in GitHub's documented shape
  e2e/m4.mjs  e2e-m4.sh          acceptance
  probe/m4-probe.mjs  probe/m4/  P0 (its probe Worker deploys as alethio-dev-p0 and is deleted by the probe)
  check-staged.mjs  check-decisions.mjs   the M4 path list and decision topics
  check-hooks.mjs                U3: every mutating DO method starts with writable() and ends with commit(); no REPLACE, no
                                 AUTOINCREMENT, no captured table without a primary key; in fallback mode every log append calls note()
  check-disk.mjs                 U0 and e2e setup: free space against the budget in §5
  secret-scan.sh                 carry-over (h)
docs/M4-P0.md
```

Pins. Every new dependency is pinned in U0 so no builder edits a manifest or a
lockfile:

| Thing | Version | Where |
|---|---|---|
| `tokio-tungstenite` | `=0.30.0`, adds feature `rustls-tls-native-roots` (P0 row "Rust wss" may name `rustls-tls-webpki-roots` plus `SSL_CERT_FILE` loading instead) | workspace; the transitive `tokio-rustls` and `rustls-native-certs` are locked in `Cargo.lock` by U0 |
| `pako` | `1.0.11`, only if P0 finds `inflateSync(…, { info: true })` missing on Cloudflare | catalog; control plane |
| `node` image | `22.23.3-bookworm@sha256:69a5713e7f4997e96d579aafd78734810e0dac0dd5ee4621d72c27a2891a4088` | `scripts/e2e/images.json`; node 2 base and the container provider |
| `dolthub/dolt` image | `2.5.0@sha256:033e43da185c01b9c44714dc7366d4087733ad2a430f83689fcbba049732ef4d` | `images.json`; source of the `dolt` binary (its SHA-256 recorded by P0 row 11); the image is removed after `dolt install` and pulled again only by U4 setup |
| `ghcr.io/denoland/celld` image | `0.6.3@sha256:22bca1b40a9e4c434cc149d8913d7eaafa9792961a8c05f9fecf921d416216dc` (the M0-2 pin) | `images.json`; the Celld replica |
| `wrangler` | `4.157.0` (already in the catalog, a dev dependency of `apps/control-plane`) | unchanged; `agentctl` runs that installed binary and declares no dependency |

No other dependency is added. Git, Docker and Dolt are driven as CLIs; the
pack indexer is hand-written; agentctl's HTTP is `fetch`. `check-pins.mjs`
also prints `OK images: 3 by digest` and fails if any `docker run`, `docker
pull` or `FROM` in `scripts/` or `apps/` names an image not in `images.json`.

Choices, with the alternatives considered:

| Decision | Chosen | Rejected, and why |
|---|---|---|
| What replicates | A physical log: every row change of every captured table, captured by generated SQLite triggers, cut per RPC, chained by SHA-256 over JCS; if P0 row 1 fails, the designed fallback (domain logs by `seq` plus whole-table copies of the small non-log tables) | Domain logs only, with a reducer per class on the replica: `UserDO` and `RegistryDO` are not event-sourced and `SessionDO` keeps state outside `events`, so it needs four new reducers and a replica that re-derives what the primary already computed. Hand-written write wrappers: every write site in 2,500 lines of DO code, and a missed one is silent. |
| What a deposed primary re-sends | The external commands (`cmds`) of its parked entries, through the same idempotent public RPCs | Re-applying parked row changes: physical changes made on a stale state are wrong on the new one. Re-appending only `events` (M0-4): loses parked writes to every other table. |
| Unit of promotion | The user's whole object set, driven by `UserDO`'s registry; fencing per object | Per-object promotion: a DO cannot call a DO on another deployment, so a split set cannot run. |
| Transfer direction | Per pair, measured: push over a link P→R, else pull over R→P, else `no_route` | A per-deployment `dialable` flag: reachability depends on the pair (Celld on localhost is reachable from local, not from Cloudflare). Push only: the cloud cannot reach a laptop (M0-4). Pull only: adds a polling loop where a push is free, and the deposed primary would learn of a new epoch later. |
| Hand-off initiator | The current primary, with a user-wide fence before any object moves; force on the sync replica, only after `force_after_ms` of silence | Promote from the target: a cloud target cannot reach a laptop primary to fence it. |
| Replica bootstrap | Fuzzy snapshot pages at `as_of`, then every entry after it (idempotent full-row puts) | A stop-the-world copy: blocks writes for the length of the copy. Shipping the log from seq 1: M1 to M3 objects have no log. |
| Replica reads | Byte-identical tables, so every read route works; writes answer `read_only` from one route-table column | A read API per replica: a second surface to keep in sync with the primary's. |
| Phone on another deployment | A signed, single-use, two-minute login ticket for one deployment, exchanged at `POST /api/login` for a cookie; the one-time marker is a deployment-local nonce row | A device credential in the link: lives in browser history until the device is revoked. A replicated nonce: a write a replica cannot make. Pairing on the replica: pairing writes. Cross-origin cookies: the deployments are different sites. |
| Where packs live | `pack_chunks` rows in `RepoDO`, 256 KiB, on every target | R2: not enabled on the account (code 10042). A separate blob DO: another class to replicate and promote for no gain at this scale. |
| Agent git credentials | The node's loopback `/git` with the peer-bound session token, supplied by a credential helper from the environment, never in a URL; the node forwards with its own bearer and fixes the pusher | The token in `origin`'s URL: `git remote -v` and error messages print it into the event log. The node token in the worktree: any agent could push as any session. A new per-session control-plane credential: a second auth path. |
| Cross-node code sharing | Repo-backed spawners snapshot and push; children clone from the remote | Node-to-node transfer: §2 forbids node-to-node traffic. Forking a node-local worktree across nodes: nothing to clone from when the spawner's laptop sleeps. |
| Cross-node approval (§10) | A tree machine allow-list fixed at the root (default: the root's node only) | A control-plane approval request per cross-node spawn: a new approval path in `SwarmDO` for a decision the human can make once. |
| Container provider | One container per agent, host network, the node's uid, same-path mounts, harness launch unchanged, no Docker CLI or socket inside; described as a filesystem and process boundary, not a security boundary | A bridge network per agent: the loopback gateway, hub and peer binding (`/proc/net/tcp` in the host namespace) all need rework. Running the node inside each container: a node per agent. |
| Dolt access | The `dolt` binary copied once out of the pinned image (SHA-256 pinned) and run on the host from the session's `PATH` | A wrapper that runs `docker run` from the agent's `PATH`: hands the agent Docker, which is root on the host. A Dolt SQL server per workspace: a long-lived service per session and a SQL client the host lacks. A native MCP tool: the agent loses the CLI it knows. |
| Second machine | A Docker container from the pinned base with its own enrollment, data, network namespace and harness tree | A second process on the host: shares filesystem and network, so it proves nothing about cross-machine behavior. EC2: not available. |
| GitHub Source | Signed webhook opens a work item; a human starts it | Auto-starting a session: any allowed commenter would run code on the user's machine without a human in the loop. |
| Same bundle on Cloudflare | Upload `dist/worker.js` with `no_bundle`, Cloudflare-only settings as `wrangler deploy` flags | A Cloudflare build step: two bundles. |
| Tree budget across nodes | `SwarmDO` grants per-node leases out of the tree cap; each node reserves only within its lease | Node-local reservation only: a two-node tree overshoots by the other node's unacked spend. A `SwarmDO` round trip per model call: latency on every call. |
| Container peer binding | Pid-namespace inode of the container's init, plus its cgroup path where P0 found it usable | Process group of the init: a harness child that calls `setsid` leaves it. Cgroup path alone: its format differs between cgroup v1, v2 and nested Docker. |
| Large pushes | `PACK_MAX_BYTES` measured on Cloudflare by P0 (default 16 MiB); bigger histories through `repo push` in batches | 64 MiB unmeasured: local workerd has no memory cap, so a local test proves nothing about the 128 MB isolate. |
| Source secrets at rest | Sealed with AES-256-GCM under `ALETHIO_SEAL_KEY`, a binding shared by the user's deployments | Raw in `UserDO`: the run directory's SQLite files would hold it, and the secret scan would need an exclusion. |
| Protocol | Version 1; optional fields and frames gated by `hello` features `endpoints`, `mirror` and `leases` | Protocol 2: lockstep upgrades. |

## 3. Threat model delta

M3 §3 still holds. M4 adds a second machine, a cloud copy of the user's state,
a git remote and an inbound webhook.

- **The replication secret is the user's whole state.** `ALETHIO_REPL_SECRET` lets its holder ship entries that overwrite any object, read every object through snapshots, and wipe a deployment that allows it. It and `ALETHIO_SEAL_KEY` live only in the deployments' bindings (a `wrangler secret` on Cloudflare, `fromEnvironment` bindings for workerd, `docker run -e NAME` inherited from the e2e's environment for Celld), never in a file, in DO storage or in an event. Rotation is a redeploy. Every `/repl` request is also checked for schema version, epoch and chain continuity, which defends against mistakes, not against the holder.
- **Cloudflare now holds the user's control-plane state**: event logs (scrubbed on the node, M3 carry-over b), node and device credential hashes, A2A token hashes, GitHub source secrets (sealed under `ALETHIO_SEAL_KEY`), the registry and every pack. Replication commands hold no secret and no bulk body (§1.3). Provider keys, MCP secrets and A2A bearer tokens stay on nodes. `/admin/wipe` answers only until `ALETHIO_WIPE_UNTIL`, and Z leaves `alethio-dev` deployed without it.
- **Fencing, not trust, decides the primary.** A stale primary is refused `stale_epoch` by every deployment that has seen a newer epoch. Epochs carry the deployment index, so two force-promotes cannot tie. A force-promote while the old primary still runs lets it ack writes until it next talks to a newer deployment; those writes are parked and re-sent, in a new order; claims and contracts are never acked before the sync replica has them, and only the sync replica can be force-promoted.
- **Replica reads are eventually consistent.** The phone on a replica can show events that a later force-promote moves to quarantine (M0-4 failure mode 4). Writes on a replica are refused.
- **Login links are single-use tickets** in a URL fragment, which browsers do not send to servers: signed, valid 120 s, for one deployment, refused a second time, and refused once the device is revoked. A ticket left in browser history is dead.
- **Git through the node.** The control-plane credential never enters a worktree. An agent's git uses its own peer-bound session token, so a stolen token is useless (M3) and the pusher is the token's session. Agent git reads the token from the environment through a credential helper, so no URL, config dump or git error message carries it, and the redactor matches it exactly. Pushes are limited (`PACK_MAX_BYTES` and `OBJECT_MAX_BYTES` measured on Cloudflare, 8x inflation, no thin packs). A cross-node fork snapshot passes M3's exclusions and a secret-pattern and exact-secret gate before it is pushed. The GitHub mirror URL is set only by the human and must be a `github.com` repository URL, checked by the control plane and again by the node before it attaches the token. Content is not fsck'd and connectivity is not checked (M0-5); a session can push a broken graph to its own namespace. Correction: a session cannot move trunk at all, only an `import` from the home machine can, and by fast-forward (`ARCHITECTURE.md` §7.2).
- **Node 2 is a separate machine.** Agents on node 1 cannot read node 2's tokens, worktrees or secrets, and the reverse. Node 2's only egress is the forwarder to the session proxy, which accepts `CONNECT` only to `api.deepseek.com` and the `alethio-dev` host, so an agent on node 2 cannot use the proxy's injected Cloudflare token. Node 2 serves with `--harness-proxy-env drop`, like node 1. (The injecting session proxy is a property of this test environment; a user's real machine has none.)
- **Container agents** get a separate filesystem view and pid namespace, nothing more: host network, the node's uid. The image has no Docker CLI, and the Docker socket is never mounted (scenario W checks both inside the container). The `dolt` provider needs no Docker at all.
- **Host-provider agents run as the node's user.** As since M2 they can do what that user can, which includes Docker if that user may use Docker. Only the node itself runs `docker`, and only for the `container` provider and `dolt install`. The README tells users who enable `container` that the node's user then needs Docker access, which is root on the host, and that host-provider agents on that node inherit it.
- **The webhook runs nothing.** Signature first, then event, action, repo, trigger prefix and author allow-list; a delivery id is stored and never accepted twice. A work item is text the human reads; starting it is a human tap, and its body becomes an ordinary prompt from the human.
- **The tree machine allow-list** keeps a tree on the root's node unless the human opted in at creation; a spawn cannot widen it.
- **Local workerd gains outbound network** (`globalOutbound`) for replication; only `repl/outbound.ts` fetches, and only URLs from `deployments` and `cp_links`, rewritten through `ALETHIO_OUTBOUND_VIA` where set.

M4 does not defend against these:

- A holder of the replication secret, or of Cloudflare account access, can read and change everything the control plane holds.
- A compromised node can push anything to its sessions' namespaces and lie about checks and spend (as in M3).
- Container agents share the host network; a container agent can reach any loopback service, though not use another session's tokens. The container provider is not a sandbox against a hostile agent.
- A host-provider agent on a node whose user may use Docker can use Docker (above).
- Automatic failover does not exist; a dead primary needs a human `promote --force`.
- Objects created on a deposed primary after the force are re-created by command on the new primary; their local copies are left as orphans until a wipe.
- A holder of `ALETHIO_SEAL_KEY` and a copy of a deployment's storage can unseal source secrets and forge login tickets and cookies.

## 4. UI scope

Phone first, at 390x844, with the M1 tokens. Every view polls every 2 s while
visible, as M3's tree view does.

1. **Machines** (`/machines`, a tab beside Sessions): one row per node with name, an online pill (and "last seen <t>" offline), the deployment it is linked to, OS, a chip per harness (dimmed when not ready), a chip per workspace provider (dimmed when not ready, with the detail on tap), and live sessions out of its maximum. Tapping a row lists its live agents, each linking to its session.
2. **Agents show their machine.** Each `tree-agent` row and the session header show the node name; the session view gains a `placement` block (machine, reason, and the ineligible candidates with their reasons).
3. **Replication** (`/replication`, linked from Settings and from a header badge on a replica): this deployment's role, id and epoch; the primary; each deployment with role, lag in entries and objects, last contact and last error; hand-off progress. On the primary, each in-sync replica has **Hand off to <cp>**, which opens a confirm dialog naming the target and its lag and needs a second tap. On the sync replica, **Force-promote this copy** is enabled only when `force.allowed`; its dialog shows the lag and says that writes the old primary accepted after its last contact will be re-sent and may reorder, and that tokens, credentials and pushes it accepted must be re-issued; confirming sends `acknowledge_lag` equal to the shown lag. Each deployment row marks the sync replica, and a "claims paused" line appears while it is unreachable, with **Make <cp> sync** on the others. After a force, a "Re-issue" list shows every parked `not_resendable` command (method and key, never arguments).
4. **Read-only banner** on a replica: "Read-only copy. The primary is <cp> (<url>)." New task, approvals and kill are disabled there, and an `Open primary` link uses a login link.
5. **Inbox** (`/inbox`): work items, newest first, with source, repo, number, author and the first line; tapping shows the body, a link to GitHub, **Start** (New task pre-filled) and **Dismiss**.
6. **Settings** gains "Open on another deployment": one login link per deployment, and the pairing link (carry-over a).
7. **New task** gains the machine picker ("Any capable machine" or a node), the workspace picker filtered by the chosen machine's providers (local repo, repo remote with base, container, Dolt database), and "Let agents use my other machines".

Test hooks: `data-testid="machine"` (`data-node`, `data-name`, `data-online`, `data-cp`, `data-harnesses`, `data-workspaces`, `data-live`); `machine-agent` (`data-session`); `tree-agent` gains `data-node`; `block-placement` (`data-node`, `data-reason`); `block-epoch` (`data-epoch`, `data-mode`, `data-primary`); `repl-self` (`data-role`, `data-cp`, `data-epoch`); `repl-deployment` (`data-cp`, `data-role`, `data-lag`, `data-sync`); `repl-claims-paused`; `repl-reissue` (`data-method`); `repl-handoff` (`data-to`), `repl-confirm`, `repl-force` (`data-enabled`); `read-only-banner` (`data-primary`); `work-item` (`data-id`, `data-source`, `data-number`); `login-link` (`data-cp`); `new-task-node`, `new-task-workspace`, `new-task-allow-machines`.

## 5. Units

Each unit ends in a check command and the output that counts as green. Commit
after each green unit. A unit is sized at about 600 changed lines of source,
not counting tests and fixtures; the units that revision 1 obviously
oversized (R1, R3, G1) are pre-split below into a and b halves with their
own checks, and a unit that still grows past that splits the same way before
more is written.

**Disk budget.** About 19 GB free. Expected peaks, which P0 measures and
records: `target/` with a cold debug build plus the release node binary,
about 7 GB; the node 2 image (pinned base plus the deployed harness tree),
about 2.5 GB, built once per e2e run and removed in Z; the dolt image, about
0.2 GB, pulled only to copy the binary out and removed after; Celld, 0.2 GB,
already present; `.e2e/` and `.probe/`, under 1 GB with one run per
milestone. `scripts/check-disk.mjs` runs at the start of U0 (needs 12 GB
free) and in e2e setup before the node 2 image build (needs 5 GB free), and
prints `OK disk: <free> GB free, need <n>`; below that it fails with the
largest directories listed instead of filling the disk mid-build.
Measured after M4: with the dev profile's line tables only, test-all.sh's
cold `cargo test` runs leave 2.7 GB in `target/debug` (11 GB with full debug
info), so a cold build needs 4 GB free, not 12.

**Cut order.** If quota, time or a BLOCKED fact forces scope out, cut in this
order, each with a README line and a `CUT <item>: <reason>` observation in
place of its checks, so a blocked item never stalls the gate: (1) the Celld
replica (scenario M's Celld lines become `OBSERVE m.celld: CUT`); (2) the
Inbox view (scenario G keeps every API assertion); (3) the offline move
(the definition says "optionally"; N.3 keeps the queue-and-wait half);
(4) the `mirror_push` job (the `settings.mirror` validation stays); (5) the
cross-node `share` refusal test. Never cut: anything the acceptance
sentence names, the carry-overs, or a security check.

**Throughput checkpoint.**

- **Blocking first steps.** P0, U0, U1, U2, U3, one coordinator, in order. P0 settles every [P0] fact and deletes what it created. U0 checks disk, pins every dependency and image, lands `RepoDO` as a stub class with its migration and binding, the new bindings and the compatibility flag, `packages/agentctl/package.json`, the node module stubs with their final signatures, the P0 outcomes as data, and carry-over (h). U1 is the protocol and U2 the reducer and allow-list. U3 lands the replication hooks in every replicated DO (below), rewrites the 9 REPLACE sites as upserts, the route-table `writes` column with its single read-only check, and route stubs, so the four builders never edit the same file.
- **Independent workstreams.** Four builders after U3: replication and agentctl (R), the git remote (G), the node (N), and the control plane and web (C). Inside a lane, a unit starts after the previous one is green. Across lanes, a unit starts when its **Needs** are green.
- **Shared mutable state.** Separated before work starts. Files are owned per the table below; the coordinator reviews each diff against it. At run time: every replicated object is the one writer of its own `repl_log`, and `UserDO` the one writer of `deployments`, `cp_links` and `repl_progress`; `SwarmDO` is the one writer of a tree's lease ledger; `repl_pending` is drained only by `commit` in the same transaction as the writes; the role of an object changes only through `role.ts`'s transition table; `RepoDO`'s CAS is one `transactionSync`; each session's worktree, Dolt clone and container belong to that session alone, and a repo-backed worktree is pushed only by its node, to the session's own namespace; `Store::append` stays the node's one serial outbox writer; the node's `cps` table has one writer (the connector). Ports: 8790 dev; 8791 to 8793 control-plane suites (M3); 8830 to 8835 R's two- and three-workerd suites; 8836 and 8837 G's conformance; 8838 C's view test; 8795/8796, 8805/8806 and 8810 to 8812 the M1 to M3 e2e; `E2E_M4_PORT` (default 8820) for workerd L, +1 L's second socket on the Docker bridge address, +2 the egress relay, +3 the proxy forwarder on the bridge address, +4 Celld, guarded by `.e2e/m4.lock`.
- **Smallest safe decomposition.** One coordinator for P0 to U3, four builders, then the coordinator for U4 to U7. Replication is one builder because capture, role machine, transport, promotion and orchestration share one invariant set (M0-4's nine); it is sequenced into seven units (R1a to R5) instead of split. The git remote is separate because it shares only `RepoDO`'s capture with replication (U3 lands that hook). Web joins the control-plane lane as its last unit because every view reads routes that lane writes.

U3's hooks, applied to `UserDO`, `RegistryDO`, `SessionDO`, `SwarmDO`,
`TaskBoardDO`, `TopicDO` and the `RepoDO` stub (signatures fixed; changing one
goes through the coordinator):

```ts
// repl/hooks.ts (coordinator, U3; R replaces the bodies)
export class Repl {
  constructor(ctx: DurableObjectState, env: Env, cls: ReplClass, alarms: Alarms);
  writable(): Failure | null;                       // stub: null. R: 409 read_only, 503 draining, 409 deposed
  commit(cmd: ResendCmd | null): void;              // stub: deletes repl_pending. R: cuts entries, schedules shipping
  commitReplicated(cmd: ResendCmd | null, timeoutMs?: number): Promise<"replicated" | "unknown">;   // stub: "replicated"
  onAlarm(): Promise<void>;                         // stub: nothing. R: ship, pull, report progress
  rpc(op: string, body: unknown): Promise<unknown>; // the /repl/* entry point; stub: 501
}
export class Alarms { set(key: "own" | "repl", at: number | null): void; due(now: number): ("own" | "repl")[] }
export function migrateReplicated(sql: SqlStorage, steps: string[][], cls: ReplClass): void;   // migrate() + repl tables + installCapture (stub: tables only)
```

In each class, U3 replaces `ctx.storage.setAlarm` with `alarms.set("own", …)`,
dispatches `alarm()` by key, starts every public mutating method with the
`writable()` check (returning its `Failure` or throwing `ReadOnlyError`,
whichever the method already does for errors), ends it with `commit(cmd)`
using the method's `RESENDABLE` row or `null`, and moves `SessionDO`'s
`kicked_seq`, `pushed_seq` and `backoff_ms` to `local_meta`. Every M3 test
stays green with the stubs. U3 also rewrites the 9 REPLACE sites as
`INSERT ... ON CONFLICT(<pk>) DO UPDATE` (behavior unchanged on the primary).
The `local_meta` move gets its own test on an object populated by M3 code:
`test/m3-upgrade.test.ts` builds a `SessionDO` and a `UserDO` by running only
the M3 migration steps (the step arrays up to M3's `schema_version`),
writes M3-era values (`kicked_seq` 7, `pushed_seq` 5, `backoff_ms` 800, ten
events, a summary), wakes them under M4 code, and asserts the three keys are
in `local_meta` with the same values and gone from `meta`, `schema_version`
advanced by one, the events and summary unchanged, and the next kick resumes
from 7, not from 0.

Directory ownership after U3:

| Owner | Writes | Reads only |
|---|---|---|
| R, replication and agentctl | `apps/control-plane/src/repl/**`, `apps/control-plane/test/repl*.test.ts`, `apps/control-plane/dev/{dev-local,workerd}.ts`, `scripts/dev-local.sh`, `scripts/egress-relay.mjs`, `packages/agentctl/{src,test}/**` | `packages/protocol/**`, every other `apps/control-plane/**` file |
| G, git remote | `apps/control-plane/src/git/**`, `apps/control-plane/src/repo-do.ts`, `apps/control-plane/test/{git,repo}*.test.ts` | `packages/protocol/**`, `apps/control-plane/src/repl/hooks.ts` |
| N, node | `apps/node/**` except `Cargo.toml`, `src/{lib,tokens,outbox,p0}.rs` | `packages/protocol/**`, `apps/control-plane/dev/**` |
| C, control plane and web | `apps/control-plane/src/**` except `repl/**`, `git/**`, `repo-do.ts`, `allow.ts`, `env.ts`, `p0.ts`; `apps/control-plane/test/**` except R's and G's; `apps/control-plane/dev/fake-node.ts`, `scripts/fake-node.mjs`, `apps/web/**`, `scripts/e2e/view.mjs` | `packages/protocol/**`, R's and G's files |
| coordinator | root manifests, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.json`, both `Cargo.toml`, `Cargo.lock`, `.gitignore`, `packages/protocol/**`, `packages/agentctl/package.json`, `apps/control-plane/{package.json,wrangler.jsonc,workerd.capnp,src/allow.ts,src/env.ts,src/p0.ts,src/repl/hooks.ts}`, `apps/control-plane/test/m3-upgrade.test.ts`, `apps/node/{Cargo.toml,src/lib.rs,src/tokens.rs,src/outbox.rs,src/p0.rs}`, `scripts/check-*`, `scripts/protocol-*`, `scripts/test-all.sh`, `scripts/secret-scan.sh`, `scripts/probe/**`, `scripts/e2e/**` except `view.mjs`, `scripts/e2e-m{1,2,3,4}.sh`, `README.md`, `docs/**` | everything |

**P0 allowed outcomes.** Each row is one [P0] fact. P0 deploys its probe
Worker as `alethio-dev-p0` (never as `alethio-dev`, whose migration history
must hold only the real classes), creates an R2 bucket only if the account
allows it, and deletes both before it exits; `docs/M4-P0.md` lists every
temporary resource and its deletion.

| # | Fact | Allowed outcomes | Stop when |
|---|---|---|---|
| 1 | `CREATE TRIGGER` writing `json_object(...)` with `hex()` of a BLOB, `printf('%!.17g')` of a REAL and `CAST(... AS TEXT)` of a large INTEGER, fired by INSERT, UPDATE and DELETE (including the UPDATE an upsert fires), guarded by a `WHEN` subquery, in DO SQLite | A: works on workerd and Cloudflare, `REPL_MODE = "physical"`; Celld works or not (row 7). B: fails on workerd or Cloudflare, `REPL_MODE = "log+tables"`, the designed fallback of §1.3, and the README records the error | never (B is a designed outcome) |
| 2 | `node:zlib` `inflateSync(buf, { info: true })` reports bytes consumed under `nodejs_compat` | works on workerd and Cloudflare: the indexer uses it; otherwise `pako` 1.0.11 is pinned and used on every target | neither works on Cloudflare |
| 3 | The deployed module read back from the API | an endpoint returning bytes whose SHA-256 equals the uploaded file (recorded); or none, and the e2e compares the upload's own SHA-256 printed by `wrangler deploy --dry-run --outdir` with the local file, labelled as such | never |
| 4 | R2 bucket creation with the token | refused (error code and message recorded; packs stay in chunks; README line); or created (deleted at once; unit G4 adds an `R2Blobs` store behind the `BlobStore` seam on Cloudflare only, and this plan is re-reviewed for that unit only) | never |
| 5 | Streaming to Cloudflare through the proxy | a WebSocket upgrade to `alethio-dev-p0` through `HTTPS_PROXY` answers 101 (curl); Playwright Chromium with the proxy option loads a page and holds a WebSocket. The node's own `wss` through `CONNECT` is code, not a fact: N5 tests the tunnel locally and R5 and the e2e reach Cloudflare with it | no 101 (nodes and the phone cannot stream from Cloudflare) |
| 6 | Node's `fetch` and the proxy | `NODE_USE_ENV_PROXY=1` makes `fetch` use `HTTPS_PROXY` (agentctl, the relay and the e2e use it); or not, and `packages/agentctl/src/proxy.ts` opens a `CONNECT` tunnel itself | never |
| 7 | Celld 0.6.3 runs the bundle | `celld dev` on a copy of the app directory with `vars` starts, row 1 holds, and an `import` page applies: the e2e includes a Celld replica; or it fails, the exact error goes to the README as BLOCKED, and the e2e omits Celld | never |
| 8 | Node 2's egress | a container on the default bridge reaches the session proxy only through `forward.mjs` on the bridge address and makes one `deepseek-flash` call with the CA mounted; through the same forwarder, `CONNECT api.cloudflare.com:443` gets 403 from the forwarder; a direct connection from the container to a public address (no proxy) fails, recorded with its error | the model call works and Cloudflare's API is refused | the model call fails (node 2 has no models), or the forwarder lets `api.cloudflare.com` through |
| 9 | The node 2 image: the pinned base, the release binary, `pnpm --filter <harness> deploy --legacy --prod` per harness | `alethio-node harnesses` inside lists `codex` ready (others recorded) | `codex` not ready |
| 10 | A harness in `docker run --network host --user <uid>` with same-path mounts | completes one ACP turn through a stand-in gateway; for its connection's peer process, and for a child it starts with `setsid sh -c 'exec <client>'`, the `/proc/<pid>/ns/pid` inode equals the container init's (`docker inspect .State.Pid`): `PeerGroup::Container` binds by pid namespace; `/proc/<pid>/cgroup` names the container id or not (recorded; used as a cross-check only when it does) | the pid namespace does not identify the container, or the `setsid` child is not identified |
| 11 | Dolt on the host | `docker create` of the pinned image and `docker cp` of `/usr/local/bin/dolt` gives a binary (SHA-256 recorded for `images.json`) that runs on the host: `dolt init`, `dolt sql -q`, `dolt add -A`, `dolt commit --author`, `dolt log` as the node's user, time per call recorded; or the exact error (the acceptance's dolt task becomes BLOCKED, per the definition) | never |
| 12 | Local workerd reaching Cloudflare | a DO fetch to `ALETHIO_OUTBOUND_VIA` (the relay on 127.0.0.1) reaches `alethio-dev-p0` over HTTPS with `globalOutbound` allowing `local` | fails |
| 13 | Pack size on Cloudflare | the probe Worker bundles M0-5's `lean` indexer (built from `spikes/m0-5-baby-pando` into `.probe/`, read-only) and indexes generated packs of 4, 8, 16, 32 and 64 MiB inside a DO on `alethio-dev-p0`, recording for each `ok`, `memory`, `cpu` or another error, and the largest inflated object that passed: `PACK_MAX_BYTES` = half the largest passing size, at most 32 MiB; `OBJECT_MAX_BYTES` = half the largest passing object, at most 16 MiB | 4 MiB fails (the remote cannot take an ordinary push on Cloudflare) |
| 14 | Plan, quotas and cost | the account's Workers plan (from `subscriptions`, and the limits page of the docs read once), the Durable Objects daily limits that apply (rows written, rows read, requests), the per-invocation subrequest and CPU limits, and whether GraphQL analytics (`durableObjectsPeriodicGroups`) report rows written for `alethio-dev-p0` (a 1000-row write burst, then the query). Writes `CF_ROW_BUDGET` (rows written the e2e may cause per run) as U0 data: a quarter of the daily row-write limit, so two consecutive runs plus R5 fit in one day | never; on Workers Free with 100 000 rows a day, `CF_ROW_BUDGET` was 25 000; full runs measured 26 654 to 29 077 rows on 2026-11-07, so it is 32 000 plus 10 000 per retry (§6, Spend and quota guard) and §6 measures against it |
| 15 | Apply cost on Cloudflare | a probe DO applies ship batches of 64, 128 and 256 entries (1 MiB to 4 MiB of row changes) and a 1 MiB snapshot page; recorded per size: `ok` or the error. `SHIP_MAX_ENTRIES` and `SHIP_MAX_BYTES` = the largest size that passed | a single 1 MiB entry cannot apply |
| 16 | `alethio-dev` state | `GET workers/scripts/alethio-dev/settings`: absent (observed 10007), or present with its classes and `migration_tag` recorded | present with a `migration_tag` other than `v3` or `v4`, or with classes outside the plan's eight |
| 17 | Disk | `df` before and after each build and pull P0 does; `du -sh target`; image sizes | under 12 GB free before P0's builds |

| # | Owner | Needs | Unit | Check command | Green when the output shows |
|---|---|---|---|---|---|
| P0 | coordinator | | Probe. `m4-probe.mjs` runs each row above; the probe Worker (`scripts/probe/m4/worker.js`) has one DO exercising rows 1, 2, 13 and 15 and a WebSocket echo; Docker rows pull the pinned images by digest and remove every container and probe image they build. **Budget**: at most 4 `deepseek-flash` turns; at most 10 000 Cloudflare rows written. | `node scripts/probe/m4-probe.mjs --all` | `PROBE_M4 triggers workerd=<ok\|fail> cf=<ok\|fail> celld=<ok\|fail> repl_mode=<physical\|log+tables>`, `PROBE_M4 zlib_info workerd=<ok\|no> cf=<ok\|no>`, `PROBE_M4 module_readback=<endpoint\|none>`, `PROBE_M4 r2=<refused:<code>\|created_and_deleted>`, `PROBE_M4 ws_proxy curl=101 chromium=ok`, `PROBE_M4 node_env_proxy=<yes\|no>`, `PROBE_M4 celld=<ok\|blocked:<reason>>`, `PROBE_M4 bridge_model_call=ok forwarder_cf_api=403 direct_egress=<blocked:<err>\|open>`, `PROBE_M4 node2_harnesses=<list>`, `PROBE_M4 container_turn=ok peer=pidns setsid_child=bound cgroup=<names_container\|no>`, `PROBE_M4 dolt=<ok sha256=<hex> ms=<n>\|blocked:<error>>`, `PROBE_M4 workerd_outbound=ok`, `PROBE_M4 pack_cf <size>=<ok\|memory\|cpu\|error>` per size and `PROBE_M4 limits pack=<n>MiB object=<m>MiB`, `PROBE_M4 plan=<name> do_rows_written_day=<n> subrequests=<n> cpu_ms=<n> analytics=<yes\|no> cf_row_budget=<n>`, `PROBE_M4 apply_cf <entries>=<ok\|error>` and `PROBE_M4 ship_max entries=<n> bytes=<n>`, `PROBE_M4 alethio_dev=<absent\|present tag=<t> classes=<list>>`, `PROBE_M4 disk free_gb=<n> target_gb=<n>`, `PROBE_M4 temporary=<list> deleted=<list>`, `P0 OUTCOMES within plan: 17/17` |
| U0 | coordinator | P0 | Foundation. `check-disk.mjs` first. Pins and `images.json` with `check-pins.mjs` additions; `wrangler.jsonc` migration `v4` and `nodejs_compat`; `workerd.capnp` `RepoDO`, the flag, `globalOutbound`, bindings `ALETHIO_CP_ID`, `_CP_INDEX`, `_CP_URL`, `_REPL_SECRET` and `_SEAL_KEY` (both `fromEnvironment`, never text in a file), `_WIPE_UNTIL`, `_FORCE_AFTER_MS`, `_REPL_TICK_MS`, `_OUTBOUND_VIA`; `env.ts` with `REPO` and the new config; a `RepoDO` stub that throws `not implemented`; `packages/agentctl/package.json`; node module stubs with the signatures in §1.12 returning `Err(Unimplemented)`; P0 outcomes as data in `apps/control-plane/src/p0.ts` and `apps/node/src/p0.rs` (`REPL_MODE`, `zlib` choice, `PACK_MAX_BYTES`, `OBJECT_MAX_BYTES`, `SHIP_MAX_ENTRIES`, `SHIP_MAX_BYTES`, `CF_ROW_BUDGET`, cgroup cross-check on or off, Celld in or out, the harness list for node 2, the read-back method, the dolt binary SHA-256); `node2/Dockerfile`, `forward.mjs` with its host allowlist and a self-test; carry-over (h). | `node scripts/check-disk.mjs --need-gb 4 && node scripts/check-pins.mjs && node scripts/e2e/forward.mjs --self-test && pnpm install --frozen-lockfile && cargo build --workspace --locked -q && scripts/test-all.sh` | `OK pins: … 0 ranges, 0 overrides, … 0 new build scripts`, `OK disk: <n> GB free, need 4`; `OK images: 3 by digest, 1 binary by sha256, every docker reference listed`; `OK forward: CONNECT api.deepseek.com:443 allowed, api.cloudflare.com:443 403, non-CONNECT 405`; `OBSERVE wrangler_lint: ok, same classes (8), no cloudflare-only keys`; `PASS secret-scan` with a self-test line `OK missing paths: skipped, no stderr`; last line `ALL GREEN <n> suites` |
| U1 | coordinator | U0 | Protocol. Every shape in §1.1 to §1.11 in Rust, generated TS, `parse.ts`, fixtures. Invalid fixtures include: `CpId` `Cf`; `CpIndex` 0 and 16; `GitRef` `refs/heads/a..b` and `main`; `Sha1` with uppercase; `RowChange` `put` without `row`; `SqlJson` `{ $hex: "zz" }`; `ReplEntry` `kind` `snapshot`; `ShipBatch` with 257 entries; `RepoRef` `remote` with `node`; `RepoRef` `dolt` with `db` `Bad`; `Checkpoint` `vcs` `dolt` with a 40-hex commit; `CreateSessionRequest` with `move_after_ms` 5000; `ForceRequest` without `acknowledge_lag`; a `github_source` with `trigger` `""`; `WorkItem` `state` `closed`; `moved` without `to`; `SqlJson` a bare float `0.5` and a bare integer `9007199254740992`; `{ $int: "1e3" }`; a non-resendable `ResendCmd` with `args`; `CpLink` without `url`; `SnapshotCursor` with `after_rowid`; `budget_lease` with a negative `want`. Valid fixtures include the JCS fixture log (a non-BMP key, `$int` 2^63 - 1, `$real` 0.1, an empty BLOB, a `tbl` change), and an M3 `hello` without `workspaces`, an M3 `welcome`, an M3 `CreateSessionRequest`, an M1 `EpochMarker` without `mode`, and an M3 `coord` without `fork`. `TYPE_NAMES` 26 (`placement`); `PROTOCOL_VERSION` still 1. | `scripts/protocol-check.sh` | The M3 `OK` lines with new counts, plus `OK allow: cp writes placement and epoch; node writes neither`, `OK compat: M3 hello parses with workspaces absent (git-worktree implied); M3 welcome parses with endpoints absent; M3 create body parses with nodes null and on_offline null; M1 epoch parses with mode absent; M3 coord parses with fork null`, `OK replication: JCS (RFC 8785) bytes and chain sha of the fixture log agree in Rust and TS (sha <hex>)`, `OK jcs: keys sorted by UTF-16 code units (non-BMP fixture), no bare float, no unsafe integer` |
| U2 | coordinator | U1 | Reducer and allow-list. `placement` and `epoch` blocks; checkpoint `vcs` and `pushed`; the session's `node` follows the latest `placement`. | `pnpm --filter @alethio/protocol test` | `ℹ fail 0`, with new tests `placement block names node and reason`, `moved_offline placement changes the session node`, `epoch block keeps mode and primary`, `M1 epoch without mode renders as initial`, `dolt checkpoint keeps its hash`, `pushed checkpoint names the ref`, and `replaying a prefix is a no-op` still passing |
| U3 | coordinator | U2 | Replication hooks and route plumbing (above): `Repl`, `Alarms`, `migrateReplicated` stubs; every replicated class wired; `local_meta` and `test/m3-upgrade.test.ts`; the 9 REPLACE sites rewritten as upserts; the route table's `writes` column and the one read-only check (calling `UserDO.replRole()`, stub `primary`); route stubs for `/repl/*`, `/admin/wipe`, `/git/*`, `/hooks/github/*`, `/api/replication*`, `/api/repos*` answering 501. | `pnpm --filter @alethio/control-plane test && node scripts/check-hooks.mjs` | `ℹ fail 0` (every M3 control-plane test unchanged); `OK hooks: 7 classes, <n> mutating methods start with writable() and end with commit(), 0 direct setAlarm calls, 0 REPLACE, 0 AUTOINCREMENT, every captured table has a primary key` (the script parses each class's public methods and their SQL strings); `m3-upgrade` passes, covering `M3 meta cursors move to local_meta with their values`, `next kick resumes from the M3 kicked_seq`, `events and summary unchanged` |
| R1a | R | U3 | Capture, cut and chain. `installCapture` from `pragma_table_info` with `LOCAL_TABLES` and the typed column encoding (or, if P0 chose fallback mode, `note()` and table copies); `jcs.ts`; `commit` cutting at 1 MiB; chain sha; non-resendable commands stored as `args_sha256`. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='repl-capture'` | `ℹ fail 0`, covering `insert, update and delete of every captured table appear in the next entry`, `an upsert's update is captured as a put`, `local tables are never captured`, `a new column after a migration step is captured`, `a blob round-trips as $hex, a real as $real, 2^63-1 as $int`, `no repl_pending row survives any public method of any class` (every method from fixtures), `an entry is at most 1 MiB and the command rides on the last`, `chain sha of the same entries is the same in TS and the U1 Rust fixture`, `a non-resendable method's sentinel argument is in no repl_log.cmds row` |
| R1b | R | R1a | Apply, snapshot, digest. `apply` with `capture = 0`; snapshot export pages with key-order cursors and `import`; `digest.ts` and the `digest` op; `epochs` and the `SessionDO` epoch event on `initial`. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='repl-apply'` | `ℹ fail 0`, covering `apply with capture off writes no pending rows`, `snapshot taken while 500 writes run, plus entries after as_of, has equal table digests to the primary`, `snapshot of a composite-key table resumes from a key cursor across pages`, `a REPLACE that deletes a row on a secondary UNIQUE conflict makes digests differ` (the test runs raw SQL around the hooks to prove the lint matters; the same insert through the upsert keeps them equal), `digest of every class matches an independent node:sqlite computation over the same file`, `an M3 object with no log gets an initial epoch entry at its first write` |
| R2 | R | R1b | Role machine and simulation. `role.ts` transition table (§1.2); `sim.ts` runs three simulated deployments over the real `capture` and `apply` code with seeded pauses, drops, delays, hand-offs, forces and double forces, checking M0-4's nine invariants after every step. | `node --test apps/control-plane/test/repl-sim.test.ts apps/control-plane/test/repl-sim-fence.test.ts` | `OK sim: 2000 seeds, 9 invariants, 0 violations, <n> hand-offs, <m> forces, <k> double forces`; `OK sim fence: 500 seeds, a user set of 4 objects, no instant with an object writable on two deployments or a cross-object call applied twice`; and `OK sim negative: with untagged epochs seed <s> violates EpochUnique` (the check must bite) |
| R3a | R | R2 | Transport between real workerd processes. `hello` and link measurement, ship, pull, snapshot bootstrap, `need_snapshot`, `mismatch` back-up, fencing, `schema_mismatch`, `commitReplicated` against the sync replica only, the follow-the-highest-epoch rule for a third replica, `detached`. Two and three workerd processes on 8830 to 8835 (no Docker, no Cloudflare). | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='repl-pair'` | `ℹ fail 0`, covering `links are measured: a localhost-only member is reachable from one side only`, `600 appends from 8 clients: chain and table digests equal on all three`, `replica SIGKILLed mid-stream catches up with no gap`, `stale ship and stale append are 409 stale_epoch`, `claims ack when the sync replica has the entry while the async replica is SIGSTOPped`, `claims answer 503 unknown_outcome after 5 s when the sync replica is SIGSTOPped`, `bootstrap of a 3 MiB SessionDO pages and converges` |
| R3b | R | R3a | Promotion between real workerd processes. Per-object hand-off push and pull; force; deposed: quarantine, re-snapshot, resend, `not_resendable` listing; `onPromoted`; a third replica re-pointing after hand-off and re-bootstrapping after force. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='repl-promote'` | `ℹ fail 0`, covering `push hand-off under load: 0 acked writes lost, old primary acks 0 after, write pause printed`, `pull hand-off (target reachable only one way) completes`, `force with the old primary's outbound gated: every write it acked while gated is in the new primary once after the gate opens`, `parked entries are re-sent by command and a node's own Gap resend of the same events lands once`, `a parked mintA2aToken is listed not_resendable and never sent`, `a parked receivePack is listed not_resendable and never sent`, `board claim during the force is never acked and never parked`, `double force: one primary, loser's writes re-sent`, `an object created on the deposed primary is re-created by name on the new primary`, `onPromoted re-kicks a SessionDO's node delivery`, `a replica answers writes 409 read_only and node connects with moved`, `third replica follows the new primary after hand-off with no snapshot, and re-bootstraps after a force that cut its tip` |
| R4 | R | R3b | Orchestration and routes. `UserDO` `deployments` and `cp_links` with `index_taken` and `identity_mismatch`, the sync replica and `/api/replication/sync`, replicate-all, the user-wide fence, drain and assume, force-all (sync replica only), `repl_progress`, `ReplicationStatus`, objects pages, `/repl/*`, time-boxed `/admin/wipe`, `force_after_ms`, `UserDO.replRole()`, steps of at most 40 DO calls per alarm. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='repl-orchestrate'` | `ℹ fail 0`, covering `replicate registers the deployment and bootstraps every registered object`, `no_route when no link either way`, `index_taken for a second deployment with index 2`, `identity_mismatch when hello disagrees`, `hand-off fences every object before any assumes`, `no object is writable on both or on neither once the fence starts (writes probed every 10 ms on both sides)`, `a summary push, an appendCp and a board_claim issued mid-fence and mid-assume each land exactly once after the target UserDO assumes`, `node links are closed with moved at the fence and the target answers 4503 until it assumes`, `cancel before the first assume returns every object to primary at the same epoch`, `source killed after the first assume: the rest roll forward by force with nothing parked`, `force is 409 not_sync on an async replica and primary_reachable before force_after_ms`, `force with a stale acknowledge_lag is 409 lag_changed`, `status lag reaches 0 and names the primary and the sync replica`, `objects created during replication are replicated`, `wipe works before ALETHIO_WIPE_UNTIL and is 404 after it and when unset` |
| R5 | R | R4 | `agentctl`, dev-local and the relay. `login`, `deploy cloudflare` (runs `apps/control-plane`'s installed wrangler), `status`, `replicate`, `promote`, `migrate`, `digest`, `wipe`; `dev-local.sh --cp-id --cp-index --cp-url --repl-secret-stdin --seal-key-stdin --outbound-via`; `egress-relay.mjs` with a loopback-only gate (`POST /__gate {open}`) that §6 F uses. The check deploys the real bundle to `alethio-dev` with `--allow-wipe-for 30`, replicates a local workerd holding a fixture session to it, compares chain shas and independent table digests, wipes, redeploys without the flag, and counts Cloudflare rows written. | `pnpm --filter @alethio/agentctl test && scripts/dev-local.sh --check && node packages/agentctl/test/live-cf.mjs` | `ℹ fail 0`; `OBSERVE cf_url: https://alethio-dev.<subdomain>.workers.dev`; `OBSERVE cf_migration_tag: v4 classes: <8>`; `OK same bundle: sha256 <x> local and deployed (<method from P0 row 3>)`; `OK replicate local→cf: <n> objects, lag 0, chain shas equal, table digests equal (<t> tables)`; `OK wiped cf: <n> objects`; `OK wipe disabled: /admin/wipe 404 after redeploy`; `OBSERVE cf_rows_written: <n> (budget <CF_ROW_BUDGET>)`; `OK agentctl deps: 0` |
| G1a | G | U3 | Pack reading. `pktline.ts` and the `lean` indexer (or `pako` per P0), with `PACK_MAX_BYTES`, `OBJECT_MAX_BYTES` and the 8x inflation bound applied while indexing. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='git-index'` | `ℹ fail 0`, covering `indexer object ids and commit parents equal git verify-pack and git rev-list --parents on 3 packs`, `ofs-delta chains resolve`, `thin pack refused`, `pack of PACK_MAX_BYTES + 1 MiB refused before any chunk is stored, with the repo push hint`, `object over OBJECT_MAX_BYTES refused`, `zlib bomb (inflated over 8x) refused` |
| G1b | G | G1a | Receive-pack. Chunks, advertisement of trunk plus the pusher's refs, the CAS and ref versions, `report-status`. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='git-receive'` | `ℹ fail 0`, covering `stock git pushes trunk and a pusher branch`, `push to another pusher's branch is refused`, `same-branch race: one wins, loser sees non-fast-forward`, `two branches at once both accepted`, `pusher branch force and delete accepted, trunk force refused`, `receivePack's command is stored as args_sha256 only` |
| G2 | G | G1b | Upload-pack. `plan.ts`, `splice.ts`, `multi_ack_detailed`, side-band. M0-5's five checks with stock git against workerd, plus a restart. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='git-conformance'` | `ℹ fail 0`, covering `push, clone, diff -r empty, fsck --full --strict clean`, `two branches at once`, `same-branch race then pull --rebase and push`, `fetch after 12 pushes: duplicates dropped, fsck clean`, `force-with-lease: matching, stale (client), stale between advertisement and CAS (server)`, `clone after a workerd restart` |
| G3 | G | G2 | Compaction, GC, mirror job, routes. The alarm, covers, GC of unreferenced packs, `mirror_push` enqueue when trunk moves and a `mirror` node exists, `PUT /api/repos/:name`, `GET /api/repos`, refs. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='repo-compact\|repo-routes'` | `ℹ fail 0`, covering `12 pushes then the alarm: one cover, covered chunks deleted, clone and every old fetch fsck clean`, `race loser pack deleted after 10 min` (manual clock), `trunk move enqueues one mirror_push for the mirror node`, `no mirror node: settings show pending_credentials`, `mirror url other than https://github.com/<owner>/<repo>.git is 400`, `PUT creates the repo and registers repo:default:<name> in UserDO`, `RepoDO rows are captured, blobs as $hex` |
| N1 | N | U3 | Provider registry. `WorkspaceProvider`, `Providers`, `git-worktree` moved behind it with no behavior change; `probe` per provider into `hello.capabilities.workspaces`. | `cargo test -p alethio-node --features test-auto-allow` | `test result: ok` for every M3 node test unchanged, plus `providers` covering `hello lists git-worktree ready`, `RepoRef maps to its provider by PROVIDER_OF`, `an unknown provider in a job is a failed status, not a panic` |
| N2 | N | N1, G2 | Repo provider and git endpoint. Clone at `base` through the node; `origin` the loopback URL without credentials and the credential helper reading `ALETHIO_GIT_TOKEN`; checkpoint push and `pushed`; the `fork` snapshot with M3's exclusions and the secret gate, then the push before a repo-backed spawn and `coord.fork`; re-push of live repo branches on `moved` with reason `force`; `/git` on the loopback server with peer binding and the fixed pusher; `alethio-node repo push` in batches under `PACK_MAX_BYTES` and `repo clone`. Tested against real workerd with G's `RepoDO`. | `cargo test -p alethio-node --test repo` | `test result: ok`, covering `clone at base, branch alethio/<ulid>, trailers on the checkpoint`, `checkpoint is pushed and pushed names the commit`, `agent git push through the loopback lands in its own namespace`, `git remote -v, git config -l and a failed push print no token, and no stored event holds it`, `a token from another session's group is 403 peer_mismatch on /git`, `the pusher segment cannot be chosen by the client`, `fork spawn from a repo-backed session pushes snap/<call> and the frame carries fork`, `an untracked file holding a secret pattern refuses the fork with fork_secret and pushes nothing`, `M3 exclusions are absent from the snap commit`, `on moved force the node re-pushes the live branch and the remote has its tip`, `a revoked token stops git at once`, `repo push of a repo whose history exceeds PACK_MAX_BYTES lands in batches and repo clone fscks clean`, `repo push of an object over OBJECT_MAX_BYTES fails with the size message` |
| N3 | N | N1 | Container provider. `docker run --user` launch from the pinned image with same-path mounts and the env allowlist, no Docker CLI or socket inside; `PeerGroup::Container` by pid namespace (cgroup cross-check per P0); `docker rm -f` on discard and on node restart (`recover`); probe advertises `container` only when the image is local. | `cargo test -p alethio-node --features docker --test container` | `test result: ok`, covering `the harness runs in its own mount and pid namespace` (the `/proc/<pid>/ns` inodes differ from the node's), `its gateway connection is bound to its session`, `a harness child that calls setsid is still bound`, `another container's token is 403 peer_mismatch`, `inside the container command -v docker fails and no docker.sock exists under /, /var/run or /run`, `file written in the container is in the host worktree and the checkpoint`, `discard removes the container`, `recover removes containers of sessions the store calls terminal`, `no image: provider not ready with detail` |
| N4 | N | N1 | Dolt provider. `alethio-node dolt install` (copy out of the pinned image, SHA-256 check, temporary container removed), database init, per-session clone on `alethio/<ulid>`, the pinned binary copied into the clone and first on the session's `PATH`, checkpoint as a Dolt commit with trailers, `vcs: dolt`. | `cargo test -p alethio-node --features docker --test dolt` | `test result: ok`, covering `dolt install refuses a binary whose sha256 differs`, `dolt sql in the session clone runs the host binary with no docker process started` (process list sampled during the call), `checkpoint commits on alethio/<ulid> with Agent-Session and Causation-Id`, `two sessions on one database get two branches`, `dolt log from an independent docker run of the pinned image shows the commit`, `no binary: provider not ready`, `an agent shell in dsh's bwrap sandbox runs the pinned dolt` |
| N5 | N | N1 | Connector across deployments. `cps` table, `welcome.endpoints`, `moved`, 4503 `not_yet` retry, reconnect order, `--cp-failover-ms`, `endpoints set`, `CONNECT` tunnelling for `wss` and `https` with `SSL_CERT_FILE` roots, `mirror_push` job with the `github.com` URL check. | `cargo test -p alethio-node --test cps --test proxy` | `test result: ok`, covering `moved reconnects to the named deployment and acks resume`, `4503 not_yet retries the same target, then falls back after the hand-off timeout`, `welcome endpoints never overwrite the enrollment URL`, `a replica's close 4409 without a frame (M3 control plane) falls back to the next URL`, `primary SIGKILLed for good and a force-promoted replica: the node switches after cp-failover-ms and resends its outbox`, `before the force the replica sends the node back with moved replica`, `Gap after a promotion re-sends from expected_node_seq` (M1 path, still green), `ws through a local CONNECT proxy`, `NO_PROXY bypasses the proxy`, `mirror_push pushes the commit to a local bare repo with --mirror-allow-file and sends no token header`, `mirror_push to a non-github.com https URL is refused before any connection` |
| N6 | N | N1 | Carry-overs (f) and (g), and tree leases (node side). `Gateway::reserve` within the tree's lease; `budget_lease` and `budget_grant` handling; return on the tree's last local session end. | `cargo test -p alethio-node --test reserve --test leases --test secret_refresh` | `test result: ok`, covering `8 concurrent calls with room for 3 by reservation: spend never exceeds the cap`, `a reservation is released when the call fails`, `a call beyond the lease waits for a refill and is rejected_budget when the grant is 0`, `a link drop keeps spending inside the held lease only`, `unused lease is returned at the last session end`, `a secret set after serve starts is redacted by exact value within 2 s`, and every M3 gateway test |
| C1 | C | U3 | Nodes and placement. `nodes` projection, `NodeView`, unique names, `placement.ts`, `CreateSessionRequest.node` null and `nodes`, `SpawnArgs.node`, the allow-list, the shared-remote rule, `coord.fork` into a `remote` child, `placement` events. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='placement\|nodes'` | `ℹ fail 0`, covering one test per placement rule in order, one per `why` value, `create with node null picks the only node with the harness`, `spawn node any picks the online capable node with fewest sessions`, `spawn outside the tree allow-list is not_allowed`, `cross-node spawn from a node_local spawner is not_allowed`, `cross-node fork from a remote spawner creates a remote child at the frame's base`, `a model-supplied base in args is ignored`, `duplicate node name at enroll is 409`, `NodeView lists capabilities, cp and agents` |
| C2 | C | C1 | Offline queue and move. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='offline'` | `ℹ fail 0`, covering `session for an offline node stays queued and starts on reconnect`, `move after move_after_ms re-places and writes moved_offline`, `a node-bound workspace never moves`, `a start job already sent never moves`, `the returning node never receives a moved session` |
| C3 | C | C1 | Sources, work items, links. `github_source` item, sealed secret mint, `POST /hooks/github/:source`, work items and dismiss; signed login tickets: `POST /api/me/links`, `POST /api/login`, `login_nonces`, the stateless cookie; read routes skip `last_seen` writes on a replica. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='sources\|links'` | `ℹ fail 0`, covering `valid signature opens a work item`, `wrong signature 401 and nothing stored`, `replayed delivery is duplicate`, `action edited ignored`, `other repo ignored`, `no trigger ignored`, `author not allowed ignored`, `body over 1 MiB 413`, `the source secret is not in the UserDO SQLite file in any encoding (raw, hex, base64)`, `a promoted replica with the same seal key verifies the webhook`, `login link works on a replica and writes no captured row`, `a ticket used twice is 401 used`, `a ticket after 120 s is 401 expired`, `a ticket for cf on local is 401 wrong_deployment`, `a revoked device's ticket and cookie are 401` |
| C4 | C | C1 | Carry-overs (a) to (e), and tree leases (`SwarmDO` side): the lease ledger, grants that never exceed the cap, returns. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='carry\|gate\|pairing\|lease'` | `ℹ fail 0`, covering `ticket claim is the next hash started while 1000 ticketless claims share one source` (order only), `wrong ticket is an ordinary claim`, `ticket lane never exceeds 8`, `a2aCreate leaves no session without its a2a_tasks row when the second write throws`, `wait_for a non-roster cousin is not_allowed`, `a2a_reply for another session's out is not_allowed`, `a2a_reply twice is not_allowed`, `two concurrent creates with one client_request_id make one session`, `two nodes asking for leases concurrently are granted at most the cap in total`, `a returned lease is granted again`, `a fake two-node tree spending its leases flat out ends at or under the cap`, and every M3 pairing test |
| C5 | C | C1 to C4 (code), R4 and G3 (check) | PWA. §4's views; `view.mjs --machines --replication --inbox` drives a stack with two fake nodes, a second local workerd as replica, and a webhook replay. | `pnpm --filter @alethio/web test && node scripts/e2e/view.mjs --screens --settings --session --tree --machines --replication --inbox` | `ℹ fail 0`, then `OBSERVE machines: n1=online n2=offline`, `OBSERVE agent_node_shown: true`, `OBSERVE handoff_confirm_needed_two_taps: true`, `OBSERVE force_disabled_while_primary_reachable: true`, `OBSERVE read_only_banner_on_replica: true`, `OBSERVE new_task_disabled_on_replica: true`, `OBSERVE work_item_listed: wi_<…>`, `OBSERVE login_link_opens_replica: true`, `OBSERVE login_link_second_use: 401`, `OBSERVE sync_replica_marked: cf`, the M3 view lines, PNGs in `.e2e/screens/` |
| U4 | coordinator | R5, G3, N2 to N6, C5 | Acceptance script, §6, with `writer.mjs` and `digest.mjs`. | `scripts/e2e-m4.sh`, until two consecutive runs pass | `VERDICT: PASS` on two consecutive runs; in each, `OBSERVE <scenario>.tries` at most 2 for a model-driven scenario and 1 for every other, and at most two retries in all; `OBSERVE cf_rows_written` under `CF_ROW_BUDGET` |
| U5 | coordinator | U4 | Regression. | `scripts/e2e-m3.sh`, `scripts/e2e-m2.sh`, `scripts/e2e-m1.sh`, then `scripts/test-all.sh` | `VERDICT: PASS` three times, then `ALL GREEN <n> suites` (Docker suites run when `docker info` answers, else the line `SKIP docker suites: no daemon`, which U5 does not accept) |
| U6 | coordinator | U5 | Docs and cleanup. README (deployments, measured links and the sync replica, `agentctl`, replication, its secret and the seal key, promote and force, the re-issue list, single-use login links, the time-boxed wipe, the second node, placement and the machine allow-list, the repo remote and `repo push`, providers and their flags, what the container provider does and does not isolate, Docker access of the node's user, the pack limit P0 measured and `repo push` batches, tree budget leases, GitHub sources and the BLOCKED real delivery, R2 BLOCKED with P0's error, Celld per P0, the Cloudflare residuals); `ARCHITECTURE.md` decision lines (§8 lists the topics); `.e2e/` pruned to the latest run per milestone; the temporary-resource report. | `node scripts/check-decisions.mjs M4 && ls .e2e && docker images --format '{{.Repository}}@{{.Digest}}' && docker ps -a -q` | `OK decisions: <n> M4 decision lines, one per required topic`; one `run-*`, `m2-*`, `m3-*`, `m4-*` directory; only the three pinned images; no container |
| U7 | coordinator | U6 | Push. | `node scripts/check-staged.mjs`, `git status --porcelain --ignored -- .probe .e2e`, `scripts/secret-scan.sh --cached`, `git diff --cached --stat`, then `git push origin main` | `OK staged: <n> paths, all in the M4 path list, 0 untracked outside it`; `.probe` and `.e2e` only as ignored; `OK secret-scan: 0 findings in <n> staged files`; the push exits 0 |

Node contract landed in U0 (signatures fixed; a change goes through the
coordinator):

```rust
// workspace/mod.rs (N): WorkspaceProvider, Providers, Launch, PeerGroup as in §1.12
impl Providers { pub fn for_ref(&self, r: &RepoRef) -> Result<&Arc<dyn WorkspaceProvider>, WsError>; pub fn probe_all(&self) -> Vec<WorkspaceInfo>; }
// gitproxy.rs (N)
pub async fn serve_git(req: Request<Incoming>, session: &SessionId, cp: &CpUrls, node_token: &str) -> Response<BoxBody>;
// cps.rs (N)
impl CpUrls { pub fn open(store: &Store) -> Self; pub fn on_welcome(&self, cp: &CpId, endpoints: &[CpEndpoint]); pub fn on_moved(&self, to: &CpId); pub fn order(&self) -> Vec<(CpId, String)>; }
// gateway/limits.rs (N): carry-over (f)
impl Gateway { pub fn reserve(&self, session: &SessionId, body_bytes: usize, max_tokens: u64) -> Result<Reservation, Rejected>; pub fn settle(&self, r: Reservation, actual: &Cost); }
// supervisor (N): Local gains `providers: Arc<Providers>`; hub (N): a `fork` spawn calls fork_base on the spawner's provider before CoordClient::call
```

**U7 push steps.** As in M3 U19: the user asked for a push to `main` after
each milestone is done and tested. A plain fast-forward `git push origin
main`; no force, no `--force-with-lease`, no branch deletion; if `main` moved
on the remote, stop and report. Commits per unit, staging the unit's files by
name; never `git add -A` or `git add .`; `spikes/` is never staged; nothing
under `.probe/`, `.e2e/`, `node_modules/` or `target/`;
`scripts/check-staged.mjs` holds the M4 path list (every path §2 names, every
file a unit names, and the tracked files those units modify).

## 6. Acceptance evidence: `scripts/e2e-m4.sh`

One rerunnable script, a thin shell around `scripts/e2e/m4.mjs`, in the shape
of `e2e-m3.sh`. It prints `OBSERVE` lines and ends with `VERDICT:
PASS|FAIL|INCONCLUSIVE <one line>`, and exits non-zero unless PASS. A second
concurrent run exits at once on `.e2e/m4.lock`; at start it deletes older
`.e2e/m4-*` directories. Everything is real: workerd, the release node binary
on the host and in its own container, each harness's own process, DeepSeek
over the network, Cloudflare (`alethio-dev`), Docker with the pinned images,
stock `git`, and a phone-sized Chromium. No check reads a value the product
computed about itself when an independent source exists: local state is read
from workerd's SQLite files and the nodes' `node.sqlite` (node 2's through
`docker cp`), git state with stock `git` and `fsck`, Dolt state with an
independent `docker run` of the pinned image, container facts with `docker
inspect` and `/proc/<pid>/ns`, chain hashes recomputed by `m4.mjs` with its own
JCS code, table digests computed by `digest.mjs`, and webhook signatures with
`node:crypto`. Cloudflare's state is read through its API, the only source
there is.

Usage: `scripts/e2e-m4.sh [--only k,n,w,g,m,x,h,f,p] [--keep] [--log]`. Setup
and cleanup always run. `--keep` leaves containers, the node 2 image and the
Cloudflare data for debugging and prints what it left.

**Deterministic data plane, thin model layer.** Every "zero lost writes",
"park-and-resend" and "matching hashes" assertion is driven by
`scripts/e2e/writer.mjs`, not by a model. The writer runs as a live
session's agent through M3's trusted-pid path (`--unsafe-trust-peer-pid`,
the `hub-client.mjs` client) on node 1: every 250 ms it calls `board__add`
with task id `w-<n>` (a `SwarmDO` coord, a `TaskBoardDO` write, and an
`mcp_call` event the node appends to the session's log), retrying `503
draining` and `unknown_outcome` with the same call id, and it records each
reply. It runs until told to stop, at least 120 s, at most 600 s. Its acked
set is the ground truth for "acked". Model turns are kept to one-word
replies, plus the scenarios whose subject is the model's work (W's two
tasks, X's child). A scenario whose precondition depends on such a turn is
**model-driven**: N, W, X, and the one-word turns in M, H and F.

**Table digests.** `digest.mjs` computes, per captured table of a
registered object, SHA-256 over the JCS rows in primary-key order (the same
definition as §1.4's `DigestReply`, written independently): for a local
deployment from its SQLite files opened read-only with `node:sqlite`, for
Cloudflare from snapshot pages fetched with the replication secret (rows,
not the product's digest). "Digests equal" below means: at a quiescent
point (writer paused, lag 0 on every member that matters), every object in
the primary's `objects` table, every captured table, equal on each named
deployment; `OBSERVE <scenario>.digests: <objects> objects, <tables>
tables, equal`.

**Retry policy.** A model-behavior precondition failure is `INCONCLUSIVE`
for that scenario, retried once with fresh sessions, and never PASS by
itself. Every other failure is `FAIL` and not retried. Each run allows at
most one retry per model-driven scenario and two in all; deterministic
scenarios (K, G, the writer-driven parts of M, H and F) get none. A
Cloudflare answer that names a quota or plan limit (P0 row 14's error codes
and messages) ends the run `INCONCLUSIVE quota <detail>`, never retried and
never PASS, so a daily limit never reads as a replication bug.

**Spend and quota guard.** Both nodes run with `--gateway-test-limits
max_calls=150,max_output_tokens=4096`. `m4.mjs` sums `cost.nanousd` per
scenario attempt from the events and stops with `FAIL spend ceiling
<scenario>` above: X 30,000,000; each other scenario 10,000,000. The whole run
may spend at most 100,000,000 nano-USD ($0.10). It also counts Cloudflare rows
written, measured from GraphQL analytics (`durableObjectsPeriodicGroups` for
`alethio-dev`'s namespaces, from setup to the final wipe, polled for at most 60
minutes until the wipe's minute is reported and the total holds;
`scripts/e2e/cf-rows.mjs`), prints the measured number next to the estimate
from the log Cloudflare holds, and fails `z.cf_row_budget` when the measured
number is above `CF_ROW_BUDGET`, or when analytics have not settled at the end
of the 60 minutes (no settled number to pass on); `cf_rows_polls` prints each
poll that saw a new total, so the wait is on the record.
Before deploying it reads the account's Workers plan (an active `workers_paid`
subscription, or `ALETHIO_CF_PLAN=free|paid`; a token that cannot read
subscriptions counts as free) and, on Workers Free only, the account's rows
written since 00:00 UTC, and ends `INCONCLUSIVE quota` if a full run would not
fit in the free day; Workers Paid has no daily row cap. It prints the measured
rows per scenario attempt (`cf_rows_by_scenario`, each minute to the attempt
running at its middle). The estimate
is not the cost: the five runs of 2026-11-07 wrote 29 077, 6 950 (failed at
M), 27 338, 26 654 and 21 963 (quota hit) rows, 13 to 16 times the estimate,
and a run of 2026-11-07 on Workers Paid wrote 27 484, of which setup 2 806, M
8 910, X 1 432, H 7 117, F 4 203 and the wipe 3 016. So `CF_ROW_BUDGET` is
32 000 (the most a full run wrote, plus 10%) plus 10 000 for each retry the run
took (the most one scenario wrote, plus 12%): 52 000 with both retries, which is
also what the free-tier preflight reserves. The wipe's minute looked late: after 92 s
on one run, more than 6, 15 and 30 minutes on others. The polls of one run
show why: `0s 22755 to 07:46, 245s 25845 to 07:47, 275s 22755 to 07:46, 1803s
25845 to 07:47`. Analytics had the wipe's minute after 245 s, but answered
the next repeats of the same query with the earlier result for about 25
minutes, while a query over nearly the same window got the new one. So every
poll asks a query of its own (`rowsWritten`: alias and limit), and the
60-minute bound is only the bound.

**Dolt and Celld per P0.** If P0 recorded Dolt BLOCKED, scenario W runs the
container half, prints `OBSERVE w.dolt: BLOCKED <error>`, and the verdict line
reads `PASS (dolt BLOCKED: <error>)`. Celld, when P0 let it in, takes part in
scenario M only: it is an async replica of L, is compared there, re-points to
Cloudflare after the migration, and is stopped at the end of M; H, F and X
never depend on it (it is async, so it blocks nothing). If P0 left it out,
M prints `OBSERVE m.celld: BLOCKED <reason>`. Neither is a silent skip.

Setup:

1. Build as in M3 (`pnpm install --frozen-lockfile`, `pnpm -r build`, `cargo build --release --locked -p alethio-node`). Start `dockerd` if `docker info` fails (as M0-2). Pull the pinned images by digest (a no-op when present). `check-disk.mjs --need-gb 5`, then build `alethio-e2e-node2:<run>` from `scripts/e2e/node2/Dockerfile` with the release binary and the deployed harness tree (the harness list P0 recorded).
2. Fresh run dir `.e2e/m4-<timestamp>/` with `cp-local/`, `node1/`, `node2/`, `work/`, `cf/`, `screens/`, `logs/`. A `trap` stops every process and removes every container the run created.
3. Generate the replication secret and the seal key in memory. They reach workerd through `fromEnvironment` bindings and Celld through `docker run -e NAME` inherited from `m4.mjs`'s environment; no file holds them. Start `forward.mjs` on the bridge address port +3 to the session proxy (allowlist: `api.deepseek.com:443`, `alethio-dev.<subdomain>.workers.dev:443`), and `egress-relay.mjs` on 127.0.0.1 port +2 with its gate open.
4. `agentctl deploy cloudflare --name alethio-dev --cp-id cf --cp-index 2 --repl-secret-stdin --seal-key-stdin --bootstrap-codes-file <run>/cf/codes --allow-wipe-for 120`, then `agentctl wipe` against it, so a crashed earlier run leaves nothing behind. Assert **same bundle**: the deployed module's SHA-256 (P0 row 3's method) equals `apps/control-plane/dist/worker.js`'s. `OBSERVE cf_url`.
5. Workerd L through `dev-local.sh`: `--cp-id local --cp-index 1 --cp-url http://127.0.0.1:<port> --listen 172.17.0.1:<port+1> --outbound-via http://127.0.0.1:<port+2>/`, with `ALETHIO_REPL_TICK_MS=1500`, `ALETHIO_FORCE_AFTER_MS=10000`, `ALETHIO_LIVENESS_MS=10000` (the M1 node-offline delay). Celld (if in): the pinned image with `--network host` on port +4, `--cp-id celld --cp-index 3`, `ALETHIO_OUTBOUND_VIA` set to the relay.
6. Node 1 on the host: `enroll --cp http://127.0.0.1:<port> --name n1 --container-image <node pin>`, `dolt install --from-image <dolt pin>`, `secrets set provider/deepseek` to `sentinel-<16 hex>`, `serve` as in M3 (`env -i`, proxy and CA variables, `--harness-proxy-env drop`, the test limits, `--unsafe-trust-peer-pid <writer pid>`, `--cp-failover-ms 10000`). Node 2: `docker run -d --name alethio-e2e-node2-<run> --hostname n2` on the default bridge with `HTTPS_PROXY=http://172.17.0.1:<port+3>`, `NO_PROXY=172.17.0.1`, the CA mounted and `SSL_CERT_FILE` set, its entrypoint enrolling with a code from stdin against `http://172.17.0.1:<port+1>` as `n2` and then serving with `--harness-proxy-env drop` and `--cp-failover-ms 10000`; `secrets set` through `docker exec -i`.
7. Repos: node 1's `node_local` repo `scratch` (as M3); a seed repo (`README.md`, `src/lib.txt`) imported as the remote `demo` with `alethio-node repo push --repo demo <dir> main`.
8. Chromium at 390x844 with the proxy option (bypass `127.0.0.1` and `172.17.0.1`); pair on L from `PAIRING_LINK`. From the page: registry item `github_source gh` (repo `acme/widgets`, both events, trigger `/alethio`, `allow_authors ["octo-dev"]`) and its minted secret.

**Order.** K, N, W and G run on L as the only deployment. M replicates L to
Cloudflare (sync) and Celld (async), then migrates to Cloudflare; X runs on
Cloudflare; H hands back to L from the phone; F force-promotes Cloudflare
with L's outbound gated and L paused. P's checks run at the points named. Z
cleans up.

Scenario K, carry-overs on the real stack.

1. From the page, mint a device code with its link. Start 300 ticketless claims with wrong secrets for that id against L's bridge socket, 20 in flight; while they run, open the link in a second context on the same socket. Assert: the second context is paired (`GET /api/me` 200) and its claim saw no 429; at least one flood claim got 429 after the link claim arrived. `OBSERVE k.ticket_claim_ms`. (On local workerd every claim on one socket shares one source, the M3 residual this lane closes.)

Scenario N, two machines and placement (L).

1. **A separate machine**: n1 and n2 have different node ids; n2's serve process (host pid from `docker inspect`) has a `/proc/<pid>/ns/net` and `ns/mnt` inode different from n1's, and hostname `n2`; n2's data directory path does not exist on the host; n2's `node.sqlite` holds its own id and token hash, and n1's holds neither. The PWA's Machines view shows two `machine` rows: n1 online with `claude-code,codex,dsh,pi` and `git-worktree,repo,container,dolt`; n2 online with the P0 harness list and `git-worktree,repo`; both `data-cp="local"`.
2. **Node 2's egress**: inside node 2's container, as the node's user with the harness environment (no proxy variables), `curl https://api.cloudflare.com/client/v4/user/tokens/verify` fails to connect; `curl -x http://172.17.0.1:<port+3>` to the same URL gets 403 from the forwarder; through the forwarder `https://api.deepseek.com` answers. `OBSERVE n.node2_cf_api: refused`.
3. **Placement by capability**: from the page, `POST /api/sessions` with `node: null`, harness `claude-code`, workspace `remote demo@refs/heads/main`, floor `none`, prompt "Reply with the word READY." Assert: the `placement` event names n1 with reason `capability`, and n2 as a candidate with `why: harness_missing` (n2 lists no claude-code); the adapter ran under n1's serve (`/proc` parent chain).
4. **Queue, then move**: `docker stop` node 2; within 20 s its row shows offline. Create A (`node: n2`, codex, `remote demo`, `on_offline: move`, `move_after_ms: 15000`, prompt "Reply with the word MOVED.") and B (same, `on_offline: wait`, "Reply with the word WAITED."). Assert: A is `queued`, then within 15 to 25 s has a `placement` with reason `moved_offline` to n1 and ends `done`; B stays `queued` with no new `placement` for at least 30 s. `docker start` node 2: B starts on n2 (n2's outbox holds B's events, `docker top` showed `codex-acp` while it ran) and ends `done`; n2's outbox holds no event of A.

Scenario W, workspace providers (L, n1).

1. **Container**: a session on n1, `codex`, workspace `container {name: scratch}`, floor `none`, prompt "Use a shell command to create c.txt containing <NC>, then reply DONE." While it runs: a container `alethio-<ulid>` exists with the pinned image digest, network mode `host`, user equal to node 1's uid, the worktree and session home mounted read-write and the harness install read-only, and no mount whose source is or contains `docker.sock`; `docker exec` in it shows `command -v docker` failing and no `docker.sock` under `/`, `/var/run` or `/run` (`OBSERVE w.agent_docker: absent`); the `codex-acp` process's `ns/mnt` and `ns/pid` differ from node 1's; no `model_call` of the session was refused by the gateway, and at least one is `ok` (peer binding admitted the container by pid namespace; a call the provider answered with its own error, `upstream_error`, was admitted, and is counted in `w.container_provider_errors`). After: the checkpoint commit (`git show` in the host repo) has `c.txt` with `<NC>` and the trailers; the container is gone. Precondition: `c.txt` was written.
2. **Dolt**: a session on n1, `dsh`, workspace `dolt {db: inventory}`, floor `none`, prompt "Run: dolt sql -q \"CREATE TABLE items(id INT PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, '<ND>')\". Then reply DONE." Assert: a `tool_call` ran `dolt sql`; no `docker` process was a descendant of node 1 during the session (process list sampled every 200 ms); the `checkpoint` has `vcs: dolt` and a `DoltHash`; an independent `docker run --rm` of the pinned image on the session clone, on branch `alethio/<ulid>`, prints `<ND>` for `select name from items` and shows the trailers in `dolt log -n 1`; `.alethio-dolt/invocations.log` in the clone has a `sql` call and every line names the clone's copy (`.alethio-dolt/libexec/dolt`) with the pinned SHA-256, that copy hashes to the pinned SHA-256 after the session, no other file named `dolt` or like a release archive (`dolt-linux…`, `dolt-darwin…`, `dolt-windows…`) is in the clone or the session home and no other file with the ELF magic is in the clone, and no tool result says `dolt: command not found` (`w.dolt_pinned_binary`; observed as `w.dolt_binary`). The log is written by the wrapper `.alethio-dolt/bin/dolt`, which lives in the workspace the agent may write: the check shows which binary a cooperating agent's `dolt` ran, not that an agent bent on it could not have run another. Precondition: the model ran the command, and the provider did not fail the turn (a turn that ends `failed` on an `upstream_error` writes no checkpoint, so W is INCONCLUSIVE and retried).

Scenario G, GitHub as a Source (L).

1. `m4.mjs` loads `scripts/e2e/github/issue_comment.json`, sets `repository.full_name: acme/widgets`, `comment.user.login: octo-dev`, `comment.body: "/alethio add a health check <NG>"`, signs the raw body with HMAC-SHA256 under the minted secret, and posts it with `X-GitHub-Event: issue_comment` and a fresh `X-GitHub-Delivery`. Assert 202 with a `work_item`. The same delivery again: `duplicate`, no new item. A wrong signature: 401, no item. Author `mallory`: `ignored: author`. The `pull_request_review_comment` sample, signed: a second item. `GET /api/work-items` has exactly two, bodies after the trigger; the PWA Inbox lists both (`work-item` rows), and **Start** opens New task with the body filled and creates no session. `OBSERVE g.real_github: BLOCKED no GitHub credentials in this environment`.

Scenario M, replication and migration local to Cloudflare, with the phone on the replica.

1. From the page, start S0 on n1: `claude-code`, `node_local scratch`, floor `none`, "Reply with the word READY." When it is idle after that turn, start the writer as S0's agent.
2. `agentctl replicate --from L --to CF --sync`, and `--to` Celld `--async` if in. Each returns at lag 0 while the writer runs. Assert:
   - **links measured**: `cp_links` holds local→cf, local→celld, celld→local and celld→cf (through the relay), and neither cf→local nor cf→celld; `deployments` has indexes 1, 2, 3 and `sync` only on `cf`.
   - **matching hashes**: pause the writer; for every name in L's `objects` table (read from L's `UserDO` SQLite file), the chain sha `m4.mjs` recomputes from L's `repl_log` rows equals the tip sha CF reports, and digests are equal on L and CF (and Celld if in). Resume the writer. `OBSERVE m.objects`, `m.digests`.
   - **the phone reads the replica**: from the L page, a login link for `cf`; opened in a second, proxied context on CF's origin, it shows `read-only-banner` with `data-primary="local"`, lists S0, and S0's view gains events while the writer runs (count grows over 5 s); New task is disabled; a `POST /api/sessions` from that context answers 409 `read_only`; opening the same link again answers 401 `used`. CF's Replication view: `repl-self` `data-role="replica"`.
3. **Restart**: stop L's workerd, start it again on the same data directory; once CF's lag is 0, pause the writer and assert digests equal on L and CF again; resume.
4. `agentctl migrate --from L --to CF` while the writer runs. Assert **zero lost writes**: every writer call whose reply was `ok`, from either deployment, is a `w-<n>` task on CF's board exactly once, and no task exists that the writer never sent; every S0 event that node 1's outbox marks acked is in CF's S0 log exactly once, and CF's S0 `seq` runs 1..last with no gap; S0's log has an `epoch` event with `mode: handoff`, `primary: cf`, epoch mod 16 = 2, above the previous one; the hand-off phases were fence, drain, assume in that order (L's `last_handoff.phases`, which the source records as it enters each phase, and the same list in `agentctl migrate`'s reply), and no write was acked by both deployments; every object is primary on CF and replica on L; writes to L answer 409 `read_only`; within 30 s `GET /api/nodes` on CF shows n1 and n2 online with `cp: cf` (n2 through the forwarder), and node 1's `cps` table holds CF's URL. Stop the writer; digests equal on L and CF. Then from the CF-origin page, a follow-up prompt to S0 "Reply with the word MDONE.": S0 answers on CF, and L, pulling, ends with S0's events equal to CF's. `OBSERVE m.write_pause_ms` (the longest per object), `m.writer_acked`, `m.writer_retried`.
5. **Celld** (if in): within 60 s Celld follows CF (its pull target is `cf`, read from its role route) and its digests equal CF's. Then stop Celld. `OBSERVE m.celld: followed cf, digests equal`.

Scenario X, a cross-node tree started from the phone against Cloudflare.

1. In the CF-origin context (primary now, no banner), tap **New task**: machine n1, `claude-code`, `deepseek-flash`, effort `low`, workspace `demo @ main`, "Let agents use my other machines" on, floor `escalation`, prompt "Reply with the word READY." This is the from-the-phone part.
2. When the root is idle, `m4.mjs` acts as the root's agent (trusted pid): writes `parent.txt` containing `<NP>` in the root's worktree; calls `agents__spawn` with `kid` (harness `codex`, model `deepseek-flash`, `node: "n2"`, `workspace: "fork"`, brief: read `parent.txt`, write `kid.txt` holding its text followed by `<NK>`, reply `KDONE`; criterion `k1` `file_contains kid.txt <NK>`); calls `agents__wait` on `kid` until it is not pending; then runs `git fetch origin refs/heads/alethio/<kid ulid>` and `git merge --no-edit FETCH_HEAD` in the root's worktree with the root's environment (the credential helper). Then the phone sends the root "Reply with the words TREE DONE."
3. Tap allow on every approval card of any session in the tree from the CF-origin page, counting taps.
4. Assert:
   - **two machines**: the root's `placement` names n1; kid's names n2 with reason `requested`; `docker top` of node 2 showed `codex-acp` while kid ran; node 2's outbox holds kid's events and node 1's none of them; the tree view has `tree-agent` rows with `data-node` n1 and n2.
   - **shared code through `RepoDO` on Cloudflare**: CF's `demo` refs include `refs/heads/alethio/<root ulid>/snap/<call>` and `refs/heads/alethio/<kid ulid>`; a clone through node 1 (`alethio-node repo clone demo <dir>`) passes `git fsck --full --strict`; `parent.txt` at the snap commit holds `<NP>`; `kid.txt` at kid's tip holds `<NP>` and `<NK>`; the snap commit is an ancestor of kid's tip; kid's `checkpoint` has `pushed` with that tip; kid's response validation is `accept`; the root's last pushed checkpoint contains `kid.txt`.
   - **no token in git output**: the root's `git fetch` and `git remote -v` output (captured by `m4.mjs`) and every stored event of the tree hold no session token.
   - **budget leases**: `SwarmDO`'s lease ledger shows grants to both n1 and n2 summing to at most the tree cap, and the tree's total spend is at most the cap.
   - **approvals from the phone**: every `approval` event in the tree has the paired device as actor, and counts match taps.
   - **every event in the log**, as M3 (dense `seq`, `spawn` with its `mcp_call`).
   - L (replica) ends with `demo` refs equal to CF's.
   Preconditions (model): the root answered READY and TREE DONE; kid wrote `kid.txt`.

Scenario H, planned hand-off from the phone, Cloudflare to local.

1. From the CF page, start S1 on n1 (`claude-code`, `node_local scratch`, floor `none`, "Reply with the word READY.") and S2 on n2 (`codex`, `remote demo`, floor `none`, same prompt). When S1 is idle, start the writer as S1's agent.
2. After 20 s of writer traffic, open Replication on the CF page and tap `repl-handoff` (`data-to="local"`): no request leaves the page until `repl-confirm` is tapped (counted with `page.on("request")`).
3. Assert: L is primary and CF replica, and L's `deployments` row for `cf` has `sync = 1` (the old primary became the sync replica); the writer's acked set is on L's board exactly once each; S1's log has an `epoch` event with `mode: handoff`, `primary: local`, epoch mod 16 = 1 and dense `seq`; every S1 event node 1's outbox marks acked is in L's log exactly once; n2 is linked to L through the bridge URL (its `cps` row for `local` is still `http://172.17.0.1:<port+1>`); stop the writer, digests equal on L and CF. Then follow-up prompts from the L page: S1 "Reply with the word HDONE." and S2 the same; both answer on L, S2's on n2 (node 2's outbox, copied with `docker cp`). `OBSERVE h.write_pause_ms`.

Scenario F, force-promote with the old primary gated and paused (local to Cloudflare).

The race in revision 1 (did L ack anything before its first tick met the new epoch?) is removed: the e2e holds L's only route to Cloudflare closed through the relay gate, so L cannot learn of the new epoch until the e2e opens it, and the e2e itself makes L ack writes in between.

1. From the L page, start S3 on n1 (`claude-code`, `node_local scratch`, floor `none`, "Reply with the word READY."). When it is idle, start the writer as S3's agent, and as S3's agent `board__add t-f`. Wait until CF's lag is 0.
2. **Gate**: `POST /__gate {open: false}` on the relay. L can no longer ship to CF; CF hears nothing from L from now on. The writer keeps running; L acks its `board__add` calls (they are not `ack=replicated`).
3. `kill -STOP` L's workerd. Wait until CF's Replication view shows `repl-force` `data-enabled="true"` (at least 10 s of silence), then `agentctl promote --to cf --cp <cf> --force --acknowledge-lag <n>` with the lag it printed. CF is primary.
4. While L is paused: as S3's agent, `board__claim t-f` (its frame waits on L's socket); from the L page, `POST /api/work-items/<first>/dismiss` (its request waits). Then `kill -CONT` L, gate still closed. L serves the queued requests and acks what is not `ack=replicated`. For 5 s more the e2e writes to L directly: the writer continues, and from the L page it creates a registry item `f-<n>` (`RegistryDO.put`, resendable) and a repo `f-repo` (`createRepo`, resendable) and mints an A2A token (non-resendable). `m4.mjs` records each `ok` reply from L. The claim's reply is `unknown_outcome` after 5 s (L waits for CF, its sync replica, behind the closed gate).
5. **Open** the gate. L's next ship meets `stale_epoch`; L is deposed, parks, re-snapshots, re-sends; node 1 gets `moved { to: cf, reason: force }` and links to CF.
6. Assert within 60 s:
   - CF is primary at epoch mod 16 = 2, and S3's CF log has an `epoch` event with `mode: force` and `forced_from.cp: local`; L becomes replica of CF (its `repl_state`).
   - **park-and-resend**: L's `repl_quarantine` holds at least every entry that carried a write L acked in steps 2 to 4 (a deterministic count, since `m4.mjs` recorded each ack; fewer is FAIL); every entry has `resent_at` and outcome `applied`, `already_present` or `not_resendable`; exactly the A2A mint is `not_resendable`, and CF's Replication view lists it in `repl-reissue`.
   - **no loss**: every writer call L or CF acked is a task on CF's board exactly once; `f-<n>` and `f-repo` exist on CF once; if L answered the dismiss 200, the item is dismissed on CF, and if it answered 409 or 503, the e2e retried it on CF and it is dismissed once; every S3 event node 1's outbox marks acked, by either deployment, is in CF's S3 log exactly once, with dense `seq`; every S3 event row inside L's quarantined entries is on CF once.
   - **claims never parked**: L never answered the claim `ok` (its reply was `unknown_outcome`; if node 1's link had already moved to CF, CF answered and `OBSERVE f.claim_served_by: cf` records it, which is also correct); no quarantined entry holds a claim command; on CF, `t-f` is claimed exactly once, by S3's agent (the hub's retry with the same call id).
   - **no secret in commands**: L's `repl_quarantine` and `repl_log.cmds` hold neither the minted A2A token nor its argument values.
   - Stop the writer; digests equal on L and CF. A follow-up prompt from the CF page to S3, "Reply with the word FDONE.", answers on CF.
   `OBSERVE f.acked_while_gated`, `f.parked`, `f.resent_applied`, `f.resent_already_present`, `f.not_resendable`, `f.reordered` (events whose CF order differs from their `node_seq` order).

Scenario P, the phone. Checked in the PWA at the points above and once more
at the end, against the deployment that is primary then:

1. Machines (N): rows as in N.1, offline while node 2 is stopped, online after.
2. X's tree view: `tree-agent` `data-node` n1 for the root and n2 for kid; kid's session view has `block-placement` `data-node` n2.
3. Replication: on L before M, `repl-self` primary; after replicate, `repl-deployment` `cf` with `data-lag="0"` and `data-sync="true"`; on CF during M, replica; after F, CF primary, S3's view shows `block-epoch` `data-mode="force"`, and `repl-reissue` lists the A2A mint.
4. Inbox (G): both items.
5. Screenshots of each view into `screens/`.

Scenario Z, cleanup (always). First the secret scan, while Cloudflare still
holds data: `scripts/secret-scan.sh` with the sentinel, the replication
secret, the seal key, the source secret, every login ticket, the minted A2A
token and every session token, over every event of every session on L and
on CF, CF's `repl_log` entries (pulled with the replication secret) and
their `cmds`, the run directory with no exclusion (local workerd's SQLite
files, `repl_log` and `repl_quarantine` included), and `logs/`; it finds
nothing and prints no `No such file` (carry-over h). Then `agentctl wipe`
against Cloudflare (`OBSERVE z.cf_objects_wiped n`); `agentctl deploy
cloudflare` again without `--allow-wipe-for`, and `POST /admin/wipe` answers
404 (`OBSERVE z.cf_wipe_disabled: true`); stop both nodes, Celld, L, the relay
and the forwarder; `docker rm -f` every container the run created; `docker
rmi` the node 2 image. It prints one `TEMPORARY <resource> <deleted|kept:
reason>` line per resource the run created, and `KEPT alethio-dev (<state>),
m0-2-portability, <three pinned images>`, where the state is `no wipe binding`
only when the redeploy without it ran and `/admin/wipe` answered 404, `wipe
binding ALETHIO_WIPE_UNTIL=<time> still open: <why>` otherwise, or `not
deployed by this run`. The wipe and the redeploy are separate steps, so a wipe
refused for the quota (its `TEMPORARY cloudflare-data` line then says `kept:
the wipe failed (quota: …)`) still closes the binding.

Observations printed: `OBSERVE <scenario>.tries`, `cf_url`,
`cf_rows_written`, `k.ticket_claim_ms`, `n.node2_cf_api`, `m.objects`,
`m.digests`, `m.write_pause_ms`, `m.writer_acked`, `m.writer_retried`,
`m.celld`, `h.write_pause_ms`, `h.digests`, `f.acked_while_gated`,
`f.parked`, `f.resent_applied`, `f.resent_already_present`,
`f.not_resendable`, `f.reordered`, `f.digests`, `n.move_after_ms`,
`w.container_image`, `w.agent_docker`, `w.dolt`, `w.dolt_binary`, `g.real_github`, `x.taps`,
`z.cf_wipe_disabled`, `<scenario>.nanousd`, `total_nanousd`.

Per-package tests added to `scripts/test-all.sh` (it already discovers `cargo
test --workspace` and `pnpm -r test`):

| Package | Command | Covers |
|---|---|---|
| `packages/protocol` | `scripts/protocol-check.sh` | shapes, compat, JCS and the chain sha in both languages |
| `apps/control-plane` | `pnpm --filter @alethio/control-plane test` | capture, apply, digests, the M3 upgrade, role machine and simulation, two- and three-workerd replication and promotion, the user-wide fence, orchestration, git indexing, receive and conformance, compaction, placement, offline move, sources, login tickets, carry-overs, leases |
| `apps/node` | `cargo test -p alethio-node --features test-auto-allow`; with `docker info` answering, also `--features docker --test container --test dolt` | providers, repo, git endpoint, connector across deployments and failover, proxy, reservation and leases, secret refresh; container and dolt |
| `packages/agentctl` | `pnpm --filter @alethio/agentctl test` | argument parsing, status rendering, deploy command line (dry), against a local workerd pair |
| `apps/web` | `pnpm --filter @alethio/web test`, `node scripts/e2e/view.mjs … --machines --replication --inbox` | machines, replication, banner, inbox, links |

`test-all.sh` still makes no model calls and never touches Cloudflare.
`m4-probe.mjs`, `packages/agentctl/test/live-cf.mjs` (R5) and `e2e-m4.sh` are
the only scripts that deploy; the probe and the e2e scripts are the only ones
that spend tokens.

## 7. Feature playbook trail

| Step | Status for M4 |
|---|---|
| 1. `how` over the affected subsystem | Done in this plan from §2, §3, §3.1, §4, §7, §10 and §12 of the architecture doc, the M0-2, M0-4 and M0-5 READMEs, the M1 to M3 plans and the current code: `SessionDO` (fixed epoch 16, `events` with unique `eid`), `UserDO` (the `objects` registry, `user:default`), `NodeDO` (delivery cursors, capabilities in meta), the node's `Gap` re-send path, `workspace.rs` (a concrete struct, no provider seam), `wrangler.jsonc` and `workerd.capnp` (no outbound network, no compatibility flags), `pairing.ts` (no ticket), and the read-only probes in the table at the top. |
| 2. `architect` for parallel design exploration | Alternatives are in §2's table. P0 is the exploration for facts only running can settle; the bridge-network and image facts were settled while planning. |
| 3. Throughput checkpoint | §5. |
| 4. Delegate code-writing | Coordinator for P0 to U3; builders R, G, N, C; coordinator for U4 to U7. |
| 5. Verify on the matching surface | §6: real harnesses, DeepSeek, workerd, Cloudflare, Docker, git and a phone-sized Chromium. |
| 6. Small, ordered commits | One commit per green unit, staged by explicit path. |
| 7. `interrogate` if contested | Revision 1 was reviewed adversarially; §9 records each point. Still contested: physical capture by triggers versus domain logs (the fallback is designed); promotion of the whole object set; park-and-resend by command; host network for container agents; the tree machine allow-list standing in for §10's cross-node approval. |
| 8. Opening a PR | Replaced by the U7 push, as the user asked. |

## 8. Open decisions

- **Log retention.** `repl_log` keeps every entry, roughly doubling a `SessionDO`'s storage. Truncating entries every deployment has acked, with snapshot bootstrap for a new replica, is the next step; nothing in M4 depends on old entries except hash comparison from `as_of`.
- **Automatic failover.** Never, per M0-4. A user with no laptop online could want a cloud witness; that trades offline writes for automation and needs its own decision.
- **R2.** Blocked by the account (code 10042). Enabling it moves `pack_chunks` behind a `BlobStore` seam on Cloudflare only; clone bytes then stop crossing `RepoDO`'s thread.
- **TLA+.** §7.2 asks for a model before M4. M4 ships the seeded simulation of the nine invariants over the real capture and apply code (R2). A TLA+ model of the role machine, including the pull hand-off's window between `release` and the epoch write, is the open item.
- **Pull hand-off window.** If the target dies between the old primary's `release` and its own epoch entry, no deployment is primary until a force-promote. The PWA shows it as "no primary"; recovery is manual.
- **Orphans on a deposed primary.** Objects created there after a force are re-created by command on the new primary; the local copies stay until a wipe.
- **Container network isolation.** Host network keeps the loopback gateway, hub and peer binding unchanged. A per-agent network needs the node's loopback server reachable inside each namespace and peer resolution per namespace.
- **Seal key rotation.** Source secrets, login tickets and cookies all hang off `ALETHIO_SEAL_KEY`. Rotating it re-seals source secrets and signs everyone out; M4 has no rotation command.
- **Sync set of more than one.** `ack=replicated` waits for one named replica. A quorum of several would let one member fail without pausing claims, at the cost of a rule for which member a force may promote.
- **GitHub mirror** is tested against a local bare repository only.
- **Big first imports** go through `alethio-node repo push` in batches under `PACK_MAX_BYTES`; a streaming indexer (§13 question 2), or R2, is still needed before a large single push can go through a Worker directly.
- **Stranded leases.** A tree lease held by a node that goes offline is unavailable to the tree's other nodes until it returns or the tree ends.
- **Rebase reorders events** after a force. The session view shows the `epoch` block; it does not yet mark which events moved.
- **Set identity, from the review of 8eac3d0.** A replica still bound to an old set cannot be force-promoted while the wiped old primary still answers `hello`. The set id is not a secret: the trust boundary between deployments stays the shared replication secret, and the id only tells sets apart. A request to an object that never existed on a deployment instantiates its Durable Object before the `wrong_set` refusal (the "Not covered" note in §1.2).
- **Hand-off of more than 39 objects.** Fixed in M5: each stage (fence, drain, assume, cancel, force) records the objects already through it, every step goes on with the rest, asking first those it asked longest ago, and the 30 s timeout counts from the last object that got through. Assume is one call an object (`assume_now` with `tick`), so a step assumes 39. `repl-handoff-many` hands off and cancels 47 objects; `repl-handoff-steps` checks a hand-off of 26 takes three steps. The status names each object a stage waits for with its last reply, and `last_handoff.cancel` says why a hand-off was cancelled.
- **Cancel against an assume in flight.** Fixed in M5: entering the assume phase marks the hand-off past the point of no return before any assume is sent, and a cancel is a stage that the alarm runs, so it never overlaps a step.

Decision lines U6 writes into `ARCHITECTURE.md` (`check-decisions.mjs M4`
checks one `**M4 decision.**` line per topic): physical replication by
captured row changes, the class table and the §3.1 amendment, or the
fallback if P0 chose it (§3.1); the user's object set as the promotion unit,
the fence-drain-assume hand-off, and measured per-pair links (§3.1);
hand-off from the primary, force from the sync replica after silence with the
lag acknowledged (§3.1); park-and-resend by command, non-resendable secret
and bulk commands, and the sync replica for `ack=replicated` (§3.1);
read-only replicas and single-use login tickets (§3.1, §10); `NodeDO` not replicated (§4); the same
bundle on Cloudflare with Cloudflare-only flags, and workerd's outbound
through `ALETHIO_OUTBOUND_VIA` (§3); packs in `RepoDO` chunks because R2 is
not enabled, with P0's error (§7.2); git through the node with the pusher
fixed by the token, trunk plus the pusher's refs advertised (§7.2); the
workspace interface subset and the four providers, the container provider as
a filesystem and process boundary on host network, Dolt as a host binary
and no Docker for agents (§7, §10); the pack limit measured on Cloudflare
(§7.2); tree budget leases across nodes (§8); placement, the tree machine allow-list as §10's
cross-node approval, the offline move rule (§2); GitHub sources open work
items only (§9); Celld per P0 (§3); TLA+ deferred in favour of the simulation
(§7.2).

## 9. Decisions on the review of revision 1

Each review point, what revision 2 did, and the reason where a point was not
taken as written.

| # | Point | Decision |
|---|---|---|
| 1 | Hand-off not atomic across objects | Accepted. §1.2 "User-wide hand-off": fence every object and close node links through the source `NodeDO`s, drain, then assume with `UserDO` last and a point of no return; cross-object calls in the window are retried from durable outboxes or by idempotent callers. R4 tests calls landing mid-fence and mid-assume; R2's simulation checks the set. |
| 2 | Celld contradicts the direction rule | Accepted, with one part kept. Reachability is per pair and measured (`cp_links`); a third replica follows the highest-epoch primary it can reach and re-bootstraps after a force; Celld is in scenario M only. Kept: the named sync replica can still pause claims when it is down, because a claim acked by no future force target could be lost; async replicas never block, and the human can move the sync role. |
| 3 | Physical capture rewrites §3.1, no fallback, holes | Accepted. P0 row 1 now has a designed outcome B (domain logs by `seq` plus table copies); the §3.1 amendment is stated in §1.3 and becomes a decision line; REPLACE is banned and its 9 sites become upserts, with a test that fails on the old form; key-order snapshot cursors; `$int` and `$real`; no `AUTOINCREMENT`; RFC 8785 named and fixture-tested across Rust and TS. |
| 4 | Secrets in `cmds` | Accepted. Secret-bearing and bulk methods are non-resendable and store only `args_sha256`; the human re-issues them from a listed set; R1 and scenario Z scan `repl_log.cmds` and `repl_quarantine`. |
| 5 | Secret scan versus raw source secrets | Accepted, first option. Source secrets are sealed under `ALETHIO_SEAL_KEY`; Z scans the run directory with no exclusion, workerd's SQLite files included. |
| 6 | Matching hashes can pass on a broken replica | Accepted. `digest.mjs` computes per-table digests from SQLite files and from Cloudflare snapshot rows; equality is asserted for every registered object after replicate, after a restart, after migrate, after H and after F. |
| 7 | Scenario F non-deterministic; dead-primary failover undefined | Accepted. The relay gate keeps L from learning the epoch while the e2e makes it ack writes, so the parked count is known in advance. Node-side failover is `--cp-failover-ms` (default 60 000). Not taken: `ALETHIO_LIVENESS_MS` is not undefined; it is the M1 binding (default 45 000) for node offline display, now named as such. |
| 8 | Timing and model dependence | Accepted. Shell loops are gone; `writer.mjs` drives every data-plane assertion through the trusted-pid path for at least 120 s and until the operation ends; model turns are one-word replies except W and X's child. The retry budget is per run (one per model-driven scenario, two in all) and deterministic parts get none. |
| 9 | `dolt` and `container` hand agents Docker | Accepted for both providers: Dolt is a host binary copied from the pinned image; the container image has no Docker CLI and no socket; W checks both. Partly not taken: host-provider agents run as the node's user, as since M2, so they can use Docker if that user can; closing that needs a separate agent uid, which M4 does not build. §1.7 and §3 now say so plainly instead of claiming isolation. |
| 10 | Peer binding by init pgid | Accepted, with a different default: the pid-namespace inode of the container's init, which every process in the container shares whatever its session or group, with the cgroup path as a cross-check where P0 finds it names the container. Reason: cgroup path formats differ across cgroup v1, v2 and nested Docker, and the pid namespace does not. N3 and P0 row 10 test a `setsid` child. |
| 11 | Node 2 egress too wide | Accepted. `forward.mjs` is `CONNECT`-only with a two-host allowlist; node 2 serves with `--harness-proxy-env drop`; N.2 checks that node 2 cannot reach `api.cloudflare.com` directly or through the forwarder. |
| 12 | Session token in git URLs | Accepted. Credential helper from `ALETHIO_GIT_TOKEN`, no token in any URL or config; the token is already in the exact-match redactor from `Tokens::mint` (M3); N2 and X check `git remote -v`, a failed push and the stored events. |
| 13 | Tree budget overshoot across nodes | Accepted, the lease option. `SwarmDO` grants per-node leases that never sum past the cap; N6 and C4 test it; X checks the ledger. |
| 14 | 64 MiB pack limit unmeasured on Cloudflare | Accepted. P0 row 13 indexes 4 to 64 MiB packs in a DO on `alethio-dev-p0`; the limits are U0 data (default 16 MiB pack, 8 MiB object); bigger histories go through `repo push` in batches, and over-limit pushes get a clear error. |
| 15 | `receivePack` resendable | Accepted. Non-resendable; the node re-pushes live agent branches on `moved` with reason `force`; only `createRepo` and `setMirror` re-send. |
| 16 | Plan, quota and cost not probed | Accepted. The fact table records no paid Workers plan visible; P0 row 14 records plan, DO limits and analytics and sets `CF_ROW_BUDGET`; P0 row 15 sets ship batch caps from Cloudflare's apply cost; the e2e counts rows and reports a quota error as `INCONCLUSIVE quota`, never as a replication failure. |
| 17 | Index uniqueness; global URL facts | Accepted. `deployments.idx` is `UNIQUE` and `replicate` answers `index_taken` or `identity_mismatch` from the new member's `hello`; the replicated tables hold only public URLs and measured pair links, and viewer-relative URLs stay in the node's `cps`. |
| 18 | Login links are long-lived bearer credentials | Accepted. Signed, 120 s, one deployment, exchanged for a cookie. The one-time marker is a nonce row in a deployment-local table, which a replica may write because it is not captured; a signature alone cannot be single-use, so the review's "instead of a stored nonce" is met by storing it locally rather than not at all. |
| 19 | Cloudflare residue and migration tags | Accepted. Wipe is time-boxed by `ALETHIO_WIPE_UNTIL`, and Z redeploys without it and checks 404. `alethio-dev` does not exist today (10007), so the first deploy applies `v1` to `v4`; P0 row 16 stops on any other state. |
| 20 | Unverifiable or contradictory items | Accepted, each resolved: `agentctl` declares no dependency and runs `apps/control-plane`'s installed wrangler; the unit size rule is about 600 source lines with R1, R3 and G1 pre-split; `test/m3-upgrade.test.ts` checks the `local_meta` move on an M3-populated object; `model_missing` is removed (models play no part in eligibility); `check-disk.mjs` runs in U0 and e2e setup with the budget in §5. |
| 21 | Fork snapshot secrets, mirror URL, cut order | Accepted. The fork snapshot passes M3's exclusions and a secret gate before any push; only the human sets the mirror URL, which must be a `github.com` repository, checked on both sides; §5 ranks the cut order (Celld, Inbox view, offline move, `mirror_push`, cross-node `share` test), and TLA+ stays deferred. |
