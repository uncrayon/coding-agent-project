# M0-5: baby Pando

## Question

Can a Worker plus a `RepoDO` speak enough of git's smart HTTP protocol that a
stock `git` client can clone, fetch, and push, with each push's pack stored as
an immutable blob and each ref moved by compare-and-swap? Yes or no.

**Answer: yes.** Stock git 2.43 passed all five checks against bare workerd.
One fetch design change is required (pack splicing, see below), and push-time
memory is the limit to plan around.

## Setup (versions)

| Thing | Version |
|---|---|
| workerd (npm, bare binary) | `1.20261021.1` (reports `2026-10-21`), compatibility date `2026-10-01` |
| git client | 2.43.0 (stock, no config beyond user name and email) |
| node (build and test driver only) | v22.23.4 |
| esbuild | 0.28.2 |
| isomorphic-git | 1.44.3 |
| pako | 1.0.11 (2.1.0 rejected, see Surprises) |
| gix-pack | 0.77.0, with gix-features 0.50.0, gix-hash 0.28.1, gix-object 0.66.1, gix-zlib 0.4.0 |
| Rust | 1.97.0, target `wasm32-wasip1` |

Ports used: 8811 (main), 8812 (all-refs mode), 8813 (disk blob store), 8814
(bakeoff). Nothing outside this directory is touched except npm and cargo
caches.

## What the prototype is

All of it is throwaway.

- `src/worker.js` has the stateless Worker and the `RepoDO` class.
  - The Worker parses pkt-lines, indexes the pushed pack, writes the blob, and
    streams fetch responses.
  - The `RepoDO` owns the SQLite tables `packs`, `pack_chunks`, `refs`,
    `ref_versions`, `version_deps`, `commits`, `commit_parents`, and
    `pack_objects`. It runs the ref CAS inside one `transactionSync`.
- `src/indexers.js` holds the pack indexers behind one switch (`INDEXER`).
  - `none` checks the pack trailer only.
  - `hand` uses pako.
  - `native` uses `node:zlib`.
  - `lean` uses `node:zlib` with two passes and bounded memory. It is the
    default.
  - `isogit` uses isomorphic-git's `GitPackIndex`.
  - `gix-idx` and `gix` use gix-pack compiled to wasm.
- `gix-wasm/` is the Rust crate. It exposes `index_pack` with a five-function
  WASI shim and no wasm-bindgen.
- `config.capnp.tmpl` is the workerd config. `lib.sh` starts and stops one
  workerd per variant by PID.
- `gen-repo.mjs` builds a deterministic history with `git fast-import`.

Three switches pick the variant: `INDEXER`, `ADVERTISE` (`trunk` or `all`),
and `BLOB` (`sqlite` for 1 MiB rows in the DO, or `disk` for a writable
workerd disk service).

### Protocol subset implemented

- Smart HTTP protocol v0 only. Clients send `Git-Protocol: version=2`, get a
  v0 advertisement back, and fall back without any config change.
- `git-receive-pack` capabilities: `report-status delete-refs side-band-64k
  ofs-delta no-thin quiet`.
  - The server advertises only `refs/heads/main` when `ADVERTISE=trunk`.
  - `no-thin` makes every pushed pack self-contained, so indexing never needs
    another pack.
- `git-upload-pack` capabilities: `multi_ack_detailed side-band-64k ofs-delta
  no-progress symref`.
- Not implemented: shallow, filter, include-tag, `packfile-uris`, and
  protocol v2.

### How the push path works

1. The Worker reads the body and splits the commands from the pack.
2. The Worker indexes the pack. The indexer checks the trailer SHA-1, inflates
   every entry, applies deltas, and computes every object id and the parents
   of every commit.
3. The Worker writes the blob, keyed by the pack checksum.
4. The Worker calls `RepoDO.commitPush`. That call is synchronous SQL in one
   transaction, so it is the CAS.

Each accepted command writes a `ref_versions` row: ref, old tip, new tip, and
pack. It also writes `version_deps` rows that point at the ref versions the
server advertised. In trunk-only mode that is the current trunk version.

The CAS rule depends on whether the client saw the ref:

- **Advertised ref.** The client's old value must equal the current tip.
- **Unadvertised ref** (any branch in trunk-only mode). The client always
  sends an all-zeros old value. The server checks that the current tip is an
  ancestor of the new tip, using `commit_parents`.

### How the fetch path works

1. `RepoDO.planFetch` starts from the ref version of each want.
2. It walks `version_deps` and collects packs. It skips any pack whose tip is
   an ancestor of a have the client sent.
3. It orders packs by first ref version.
4. It marks objects already present in an earlier selected pack as
   duplicates.
5. The Worker streams one pack with a new header and trailer.
   - It copies a pack with no duplicates byte for byte. The pack's internal
     OFS_DELTA distances stay valid.
   - It splices a pack with duplicates. It copies compressed entries,
     recomputes OFS_DELTA distances, and rewrites a delta whose base was
     dropped as a REF_DELTA to the earlier copy. Nothing is inflated.

## What run.sh does

1. Installs the pinned npm packages and builds the gix wasm (or prints
   `BLOCKED`).
2. Bundles the Worker with esbuild.
3. Generates a 300-file, 400-commit seed repo (5.2 MB pack).
4. Runs checks (1) to (5) against workerd on port 8811.
   - Races use a test-only barrier in the Worker (`/_test/barrier`). It holds
     N receive-pack requests, after indexing and before the CAS, until all N
     arrive. Every racer has seen the same advertisement, so the race is real.
   - The lease race uses `/_test/stall` to hold one push between its
     advertisement and its CAS.
5. Compares trunk-only and all-refs advertisement.
6. Restarts workerd and clones again.
7. Repeats push and clone with the disk blob store.
8. Runs the indexer bakeoff. Each variant gets a fresh workerd, three runs on
   each of three packs, and `/proc/<pid>` CPU ticks and `VmHWM`.

`run.sh` deletes `.run/` first, so it is safe to run twice. The output below
is the second of two back-to-back runs with no code change between them.
Earlier runs found the bugs listed in Surprises. Commit ids differ between
runs because the test commits contain timestamps. The seed ids are fixed.

## Observations

```
== setup
OBSERVE versions: workerd 2026-10-21, git 2.43.0, node v22.23.4, isomorphic-git 1.44.3, pako 1.0.11, gix-pack 0.77.0
OBSERVE bundle_bytes: worker.js 360040, gixidx.wasm 394133
OBSERVE seed_repo: 300 files, 400 commits, main=34fc6ea8c3765cf6d85303c7b5e9d1a06898fdb2
== (1) push a new repo, clone it elsewhere, compare trees
    To http://127.0.0.1:8811/demo.git
     * [new branch]      main -> main
OBSERVE push_initial: 316 ms wall, pack 5246468 bytes, 3485 objects
OBSERVE clone_initial: 295 ms wall, sent 1 stored pack(s), 5246468 bytes
OBSERVE clone_tree_sha: PASS (cf021b606c1cae57ac8f40d7cdab2b4595e679d6)
OBSERVE clone_files_identical: PASS (identical)
OBSERVE clone_fsck: PASS (clean)
== (2) concurrent pushes to two different branches
OBSERVE two_branch_wall: 27 ms for both pushes
    refs/heads/agent-b ok=true gate_released=1793859500330 cas_at=1793859500330
    refs/heads/agent-a ok=true gate_released=1793859500331 cas_at=1793859500331
OBSERVE two_branch_both_ok: PASS (00)
OBSERVE two_branch_server_refs: PASS (2)
== (3) two pushes racing on the same branch (trunk, advertised)
  A:
    To http://127.0.0.1:8811/demo.git
     ! [remote rejected] main -> main (non-fast-forward (ref is at ae01531, push expected 34fc6ea))
    error: failed to push some refs to 'http://127.0.0.1:8811/demo.git'
  B:
    To http://127.0.0.1:8811/demo.git
       34fc6ea..ae01531  main -> main
  H (unrelated branch, same barrier):
    To http://127.0.0.1:8811/demo.git
     * [new branch]      agent-h -> agent-h
    refs/heads/main ok=true gate_released=1793859500512 cas_at=1793859500512
    refs/heads/main ok=false gate_released=1793859500513 cas_at=1793859500514
    refs/heads/agent-h ok=true gate_released=1793859500514 cas_at=1793859500515
OBSERVE race_bystander_branch_ok: PASS (0)
OBSERVE race_trunk_exactly_one_wins: PASS (1)
OBSERVE race_trunk_loser_reason: PASS (1)
OBSERVE race_trunk_loser_recovers: PASS (ok)
== (3b) same race on a non-trunk branch (not advertised on push)
  A:
    To http://127.0.0.1:8811/demo.git
     * [new branch]      shared -> shared
  B:
    To http://127.0.0.1:8811/demo.git
     ! [remote rejected] shared -> shared (non-fast-forward (ref is at 61908da))
    error: failed to push some refs to 'http://127.0.0.1:8811/demo.git'
OBSERVE race_branch_exactly_one_wins: PASS (1)
OBSERVE race_branch_loser_reason: PASS (1)
OBSERVE orphan_packs_after_races: 2 stored packs referenced by no ref version
== (4) fetch after several pushes
OBSERVE pushes_since_clone_c: 12 accepted pushes since C cloned
    From http://127.0.0.1:8811/demo
       34fc6ea..f22a4c7  main       -> origin/main
     * [new branch]      agent-a    -> origin/agent-a
     * [new branch]      agent-b    -> origin/agent-b
     * [new branch]      agent-h    -> origin/agent-h
     * [new branch]      shared     -> origin/shared
OBSERVE fetch_stored_packs: 49 ms wall, 10 stored packs (14824 B, 79 objects, 12 duplicates dropped, 11 ref versions walked), sent 67 objects in 13708 B
OBSERVE fetch_fresh_repack: 67 objects, 5576 bytes thin, 5576 bytes non-thin
OBSERVE fetch_ref_main: PASS (f22a4c705646aa37a2df754692219a401d7eec55)
OBSERVE fetch_ref_agent-a: PASS (f92ed647552f99ec496e7bfc1d79df6afa60a901)
OBSERVE fetch_fsck: PASS (clean)
OBSERVE clone_after_pushes: 399 ms wall, 11 stored packs (5261292 B, 3564 objects, 12 duplicates dropped, 11 ref versions walked), sent 3552 objects in 5260144 B
OBSERVE clone_fresh_repack: 3552 objects, 1414723 bytes
OBSERVE clone_after_pushes_fsck: PASS (clean)
OBSERVE clone_after_pushes_tree: PASS (fbc9d7a8b9b681f22c8dd46bec07f76ecf2d4662)
OBSERVE repo_storage: 15 packs, 5266590 pack bytes, SQLite file 6094848 bytes, 419 commits indexed
== (5) --force-with-lease on trunk
    To http://127.0.0.1:8811/demo.git
     + f22a4c7...8101b54 main -> main (forced update)
OBSERVE lease_ok_forced_update: PASS (8101b54dfa9bd4435cbf05935f4618c7546ee299)
    To http://127.0.0.1:8811/demo.git
     ! [rejected]        main -> main (stale info)
    error: failed to push some refs to 'http://127.0.0.1:8811/demo.git'
OBSERVE lease_stale_rejected_by_client: PASS (1)
    To http://127.0.0.1:8811/demo.git
     ! [remote rejected] main -> main (non-fast-forward (ref is at 5127ada, push expected 8101b54))
    error: failed to push some refs to 'http://127.0.0.1:8811/demo.git'
OBSERVE lease_toctou_rejected_by_server_cas: PASS (1 1)
OBSERVE lease_toctou_b_kept: PASS (5127ada30aca3b8771bcd706ce732a6cef364585)
== trunk-only vs all-refs advertisement on push
OBSERVE branch_push_packs_trunk-only: 1141B/4obj, 1408B/8obj, 1673B/12obj
OBSERVE branch_force_with_lease_trunk-only: ! [rejected]        feat -> feat (stale info)
OBSERVE branch_delete_trunk-only: error: unable to delete 'feat': remote ref does not exist
OBSERVE branch_push_packs_all: 1142B/4obj, 1167B/4obj, 1195B/4obj
OBSERVE branch_force_with_lease_all: + 6f5dce0...77e820e feat -> feat (forced update)
OBSERVE branch_delete_all: - [deleted]         feat
== restart: workerd process restarted, repo still served
OBSERVE restart_clone_tree: PASS (626cd5edc4397a4695eefd3ad573d59953c555ce)
== blob store variant: workerd disk service instead of DO SQLite chunks
OBSERVE disk_push_initial: 340 ms wall, files in packdir: 1, SQLite file 774144 bytes
OBSERVE disk_clone_initial: 313 ms wall
OBSERVE disk_clone_tree: PASS (cf021b606c1cae57ac8f40d7cdab2b4595e679d6)
== indexer bakeoff (CPU and peak RSS of a fresh workerd per variant, 3 runs each)
OBSERVE inflated_seed: 5246468 B pack inflates to 16549335 B of objects
OBSERVE inflated_big: 22503323 B pack inflates to 76787611 B of objects
OBSERVE index_small_none: 1861 B pack, 0 ms CPU/run, peak RSS 69 MB (idle 68 MB), {"count":11,"objects":null,"commits":null,"objectsDigest":null,"commitsDigest":null}
OBSERVE index_small_native: 1861 B pack, 3 ms CPU/run, peak RSS 70 MB (idle 68 MB), {"count":11,"objects":11,"commits":3,"objectsDigest":"818ed4899883","commitsDigest":"6992a9082cfa"}
OBSERVE index_small_lean: 1861 B pack, 3 ms CPU/run, peak RSS 65 MB (idle 63 MB), {"count":11,"objects":11,"commits":3,"objectsDigest":"818ed4899883","commitsDigest":"6992a9082cfa"}
OBSERVE index_small_hand: 1861 B pack, 3 ms CPU/run, peak RSS 70 MB (idle 68 MB), {"count":11,"objects":11,"commits":3,"objectsDigest":"818ed4899883","commitsDigest":"6992a9082cfa"}
OBSERVE index_small_isogit: 1861 B pack, 10 ms CPU/run, peak RSS 72 MB (idle 68 MB), {"count":11,"objects":11,"commits":3,"objectsDigest":"818ed4899883","commitsDigest":"6992a9082cfa"}
OBSERVE index_small_gix-idx: 1861 B pack, 3 ms CPU/run, peak RSS 69 MB (idle 63 MB), {"count":11,"objects":11,"commits":null,"objectsDigest":"818ed4899883","commitsDigest":null}
OBSERVE index_small_gix: 1861 B pack, 6 ms CPU/run, peak RSS 74 MB (idle 64 MB), {"count":11,"objects":11,"commits":3,"objectsDigest":"818ed4899883","commitsDigest":"6992a9082cfa"}
OBSERVE index_seed_none: 5246468 B pack, 6 ms CPU/run, peak RSS 82 MB (idle 68 MB), {"count":3485,"objects":null,"commits":null,"objectsDigest":null,"commitsDigest":null}
OBSERVE index_seed_native: 5246468 B pack, 186 ms CPU/run, peak RSS 258 MB (idle 68 MB), {"count":3485,"objects":3485,"commits":400,"objectsDigest":"96fd2d3829a3","commitsDigest":"3c592e84f51f"}
OBSERVE index_seed_lean: 5246468 B pack, 253 ms CPU/run, peak RSS 224 MB (idle 68 MB), {"count":3485,"objects":3485,"commits":400,"objectsDigest":"96fd2d3829a3","commitsDigest":"3c592e84f51f"}
OBSERVE index_seed_hand: 5246468 B pack, 256 ms CPU/run, peak RSS 241 MB (idle 68 MB), {"count":3485,"objects":3485,"commits":400,"objectsDigest":"96fd2d3829a3","commitsDigest":"3c592e84f51f"}
OBSERVE index_seed_isogit: 5246468 B pack, 763 ms CPU/run, peak RSS 198 MB (idle 68 MB), {"count":3485,"objects":3485,"commits":400,"objectsDigest":"96fd2d3829a3","commitsDigest":"3c592e84f51f"}
OBSERVE index_seed_gix-idx: 5246468 B pack, 200 ms CPU/run, peak RSS 104 MB (idle 64 MB), {"count":3485,"objects":3485,"commits":null,"objectsDigest":"96fd2d3829a3","commitsDigest":null}
OBSERVE index_seed_gix: 5246468 B pack, 1083 ms CPU/run, peak RSS 107 MB (idle 68 MB), {"count":3485,"objects":3485,"commits":400,"objectsDigest":"96fd2d3829a3","commitsDigest":"3c592e84f51f"}
OBSERVE index_big_none: 22503323 B pack, 23 ms CPU/run, peak RSS 126 MB (idle 63 MB), {"count":13453,"objects":null,"commits":null,"objectsDigest":null,"commitsDigest":null}
OBSERVE index_big_native: 22503323 B pack, 643 ms CPU/run, peak RSS 561 MB (idle 63 MB), {"count":13453,"objects":13453,"commits":1500,"objectsDigest":"a9d4509e6e21","commitsDigest":"f2625dbe00c8"}
OBSERVE index_big_lean: 22503323 B pack, 896 ms CPU/run, peak RSS 378 MB (idle 64 MB), {"count":13453,"objects":13453,"commits":1500,"objectsDigest":"a9d4509e6e21","commitsDigest":"f2625dbe00c8"}
OBSERVE index_big_hand: 22503323 B pack, 920 ms CPU/run, peak RSS 419 MB (idle 63 MB), {"count":13453,"objects":13453,"commits":1500,"objectsDigest":"a9d4509e6e21","commitsDigest":"f2625dbe00c8"}
OBSERVE index_big_isogit: 22503323 B pack, 3113 ms CPU/run, peak RSS 351 MB (idle 63 MB), {"count":13453,"objects":13453,"commits":1500,"objectsDigest":"a9d4509e6e21","commitsDigest":"f2625dbe00c8"}
OBSERVE index_big_gix-idx: 22503323 B pack, 780 ms CPU/run, peak RSS 173 MB (idle 63 MB), {"count":13453,"objects":13453,"commits":null,"objectsDigest":"a9d4509e6e21","commitsDigest":null}
OBSERVE index_big_gix: 22503323 B pack, 5490 ms CPU/run, peak RSS 179 MB (idle 63 MB), {"count":13453,"objects":13453,"commits":1500,"objectsDigest":"a9d4509e6e21","commitsDigest":"f2625dbe00c8"}
VERDICT: PASS stock git clone/fetch/push/force-with-lease work against a Worker+RepoDO with packs as immutable blobs and per-ref CAS; risk is push-time indexing memory
```

Notes on the numbers:

- **Repeatability.** Across four runs, seed `lean` measured 246, 243, 263,
  and 253 ms. `gix-idx` measured 203, 200, 216, and 200 ms. Big `gix`
  measured 5503, 5440, 5493, and 5490 ms. The gaps between indexers are 3x to 5x, far above
  that spread.
- **Small pack.** CPU for the 1.9 KB pack is at or below the 10 ms tick
  resolution of `/proc/<pid>/stat`. Read it as "10 ms or less".
- **Peak RSS** is the whole workerd process, after three runs, with lazy GC.
  It is an upper bound, not the live set.
- **Live set (inferred, not measured).** `native` and `hand` keep every
  inflated object, so they hold the pack plus its inflated size: about
  5 + 16.5 MB for the seed and 22.5 + 77 MB for the big pack. `lean` holds the
  pack plus one delta chain plus its siblings. `gix` holds three copies of the
  pack.
- **No local memory cap.** Local workerd enforces no isolate memory limit.
  `v8Flags = ["--max-old-space-size=8"]` did not stop any indexer on the
  22.5 MB pack. Either workerd ignores the flag or the buffers are external
  memory. A real 128 MB check is BLOCKED locally.
- **Why a clone sends 5.26 MB when a fresh repack is 1.41 MB.** Serving
  stored packs passes on the pusher's delta quality. The seed was built by
  `git fast-import`, whose pack is 5,248,588 bytes. `git push` reuses those
  deltas and sends 5,246,468 bytes. After `git repack -adf` the same objects
  push as 1,409,999 bytes. So the ratio comes from the client's pack, not from
  serving overhead. Serving overhead is the 12 dropped duplicates and the
  `none` row: 26 ms to SHA-1 a 22.5 MB pack.
- **Why the incremental fetch sends 13,708 B when a fresh repack is
  5,576 B.** The fetch draws on 10 small no-thin packs. Each carries full copies
  of the trees it touched, where a fresh repack deltas them against each
  other. This is inferred from the pack shapes and was not broken down per
  object.

## Verdict

**PASS on all five checks.**

1. **Push, clone, compare.** The tree SHA matches, `diff -r` is empty, and
   `git fsck --full --strict` is clean.
2. **Two branches pushed at once.** Both are accepted on the first try with no
   retry. In (3), an unrelated branch push held in the same barrier as the
   trunk race is accepted while the trunk loser fails its CAS. The two CAS
   calls land within 1 ms of each other, in either order (before in one run,
   after in the next).
3. **Same-branch race.** Exactly one push wins. The loser sees
   `! [remote rejected] main -> main (non-fast-forward (ref is at X, push
   expected Y))`, then `pull --rebase` and push succeed. The same holds on an
   unadvertised branch.
4. **Fetch after 12 pushes.** The server selected 10 stored packs (14,824 B)
   and dropped 12 duplicates. It sent 13,708 B against a 5,576 B fresh repack.
   The clone after all pushes sent 11 packs, 3,552 objects, 5,260,144 B,
   against 1,414,723 B for a fresh repack (see the note above). Both pass
   `fsck`.
5. **`--force-with-lease`.**
   - A matching lease force-updates trunk.
   - A stale lease is rejected by the client (`stale info`).
   - A lease that goes stale between the advertisement and the CAS is
     rejected by the server CAS, and the other push is kept.

**Library choice: hand-written `lean` indexer on `node:zlib`, no git
library.** No library implements the server protocol. pkt-lines, negotiation,
and pack splicing are about 350 lines of JS either way. The library only
indexes the pack. All five indexers produce identical object and
commit-parent digests on all three packs.

- `lean` costs 40 to 50 ms of CPU per MB of pack.
- isomorphic-git is 3x slower. It also skips objects it cannot resolve
  (`catch (err) { continue }` in `GitPackIndex.fromPack`), so it needs an
  extra count check to count as validation.
- `gix-idx` matches `lean` on CPU with the lowest memory. Getting commit
  parents through gix's public API needs a second decode pass, which costs 5x.
  It also needs the `wasm` feature and a WASI shim, because
  `index::write_data_iter_to_stream` calls `Instant::now()`.

gix is the upgrade path if memory becomes the constraint. The way to get
there is to call `cache::delta::Tree::traverse` directly, to read parents in
one pass.

**Validation skipped** compared with Pando or `receive.fsckObjects`:

- No fsck of object contents. That covers malformed commits, tree entry
  order, modes, and `.git` paths.
- No connectivity check that every tree and blob reachable from the new tip
  exists in the closure. A bad client could point a ref at a broken graph.
- No check that commit parents are already known.
- No allocation limits, so a zlib bomb is not caught.
- No SHA-1 collision detection.

These are kept:

- The trailer checksum, every zlib stream, and inflated sizes.
- Delta application.
- Every object id.
- Rejection of thin packs.

**Biggest risk: push-time indexing memory on Cloudflare.** A Worker must hold
the pushed pack and resolve it inside 128 MB per isolate. That limit includes
the JS heap and wasm. Agent pushes are KB-sized and cost 10 ms or less. The
first import of an existing repo is the problem. `native` and `hand` hold
about 4.4x the pack size (inferred). `lean` and `gix` hold 1x to 3x. CPU is
not the binding limit: 50 ms/MB against a 30 s default allows about 600 MB.
So imports above a few tens of MB need one of two things:

- A streaming indexer that writes the blob while it indexes.
- An import path that runs on a node.

The second risk is trunk-only advertisement.

- It makes non-trunk refs impossible to force-push, lease, or delete with a
  stock client. The client refuses locally, and the server cannot tell
  `--force` from a normal push.
- It makes each branch push re-send every branch commit since trunk.

**Recommendation: keep `repo` in the control plane.** Two changes are needed.

- Store packs in R2 on Cloudflare and Celld, so clone bytes do not cross the
  DO's single thread.
- Import large repos from a node, or after a streaming indexer exists.

A small service on a node is not needed for correctness. Keep it as the
fallback only if a streaming indexer cannot fit large imports under 128 MB.

## Surprises

- **Concatenating stored packs breaks `git clone`.** The inline pack carries
  the same object twice after a merge or a second push to a branch, and
  `git clone` dies with `fatal: The same object 0f40… appears twice in the
  pack`. Incremental `git fetch` accepted the same kind of pack. The cause is
  that clone runs `index-pack --check-self-contained-and-connected`, which
  turns on strict mode. The fix is the splice above, which needs the per-entry
  table from push time. It is the same primitive LSM compaction needs, so
  compaction can merge packs without inflating them.
- **Plain `NAK`/`ACK` negotiation does not work over stateless HTTP.** After a
  single plain `ACK`, git sends `done` with no haves and reads pack data
  directly. Any `ACK` or `NAK` line then fails with `bad band #78`.
  `multi_ack_detailed` (`ACK x common`, `ACK x ready`, `NAK`, then a final
  `ACK x`) fixed it. Every real HTTP server advertises it.
- **pako 2.1.0 cannot find object boundaries.** After a zlib stream ends, it
  restarts on the trailing bytes and reports `incorrect header check`. pako
  1.0.11 and `node:zlib` with `{ info: true }` both report the bytes consumed,
  and both work in workerd.
- **Trunk-only advertisement blocks branch maintenance.** A stock client
  refuses `--force-with-lease` and delete for an unadvertised ref before it
  sends anything. Plain `--force` cannot be told apart from a normal push, so
  the server's fast-forward check rejects it.
- **Leftover packs.** Every race loser leaves a stored pack that no ref
  version references (2 in this run). Blobs are immutable, so a GC pass is
  required.
- **Local storage is small.** The disk blob store keeps the DO's SQLite file
  at 774 KB versus 6.1 MB with chunked rows. Push and clone wall times
  were close locally: 340 ms and 313 ms on disk, 316 ms and 295 ms on SQLite. The real
  difference is that SQLite chunks route every clone byte through the DO.
- **R2 is not available in bare workerd.** The `r2Bucket` binding in
  workerd's schema "turns operations into HTTP requests aimed at the named
  service" (`CF-R2-Request`). Bare workerd ships no such service, so R2 was
  not tried locally.

## What this changes in the architecture doc

Proposed edits to `docs/ARCHITECTURE.md`. Do not apply them from here.

- **§7.2, blob store row.** Local workerd should use a writable `disk`
  service. Its PUT and GET by key are tested here and are shaped like R2.
  DO SQLite chunked rows also work: 1 MiB rows, under the 2 MB row limit.
  However, they put every clone byte on the DO's thread, and they count
  toward the 10 GB per-object limit. Use R2 on Cloudflare and Celld.
- **§7.2, push advertisement.** Replace "advertise only trunk" with
  "advertise trunk plus the pusher's own refs". Pick the pusher's namespace
  from the URL, for example `/a/<agent>/repo.git`. Trunk-only breaks lease,
  force, and delete for branches. It also makes each branch push re-send the
  whole branch.
- **§7.2, fetch row.** Inline fetch over protocol v0 works by splicing stored
  packs into one pack with duplicates removed. Make `packfile-uris` (protocol
  v2) an optimization, not a requirement. Store a per-entry table (offset,
  data offset, end, type, base) for each pack at push time.
- **§7.2, compaction.** A DO alarm can compact packs with the same splice. It
  does not inflate, but it keeps the pushers' delta quality, which was 3.7x
  worse than `repack -adf` here. Recovering that needs a real delta search,
  which belongs on a node.
- **§7.2, new requirements.**
  - Advertise `no-thin` on push.
  - Advertise `multi_ack_detailed` on fetch.
  - GC packs that no ref version references.
- **§13, question 2.** Answered: no git library inside the Worker. Use a
  hand-written indexer on `node:zlib`, with gix-pack in wasm as the
  lower-memory upgrade.
- **§7.2, "Risk" paragraph.** Replace it. The risk is no longer the protocol.
  It is indexing memory for large first imports.
