# M0-4: log replication with epoch fencing

## Question

Does shipping a Durable Object's append-only event log by `seq`, plus an epoch number that fences every write, give us replication and safe promotion between independent `workerd` instances? And with only two nodes, where should the authority that hands out epochs live?

The answer is yes, with four rules this spike found necessary. The authority should be the user's explicit `promote`, not a time-based lease. See [Verdict](#verdict).

## Setup (versions)

| Component | Version |
|---|---|
| `workerd` (npm, native ELF binary) | `1.20261104.1` (reports `workerd 2026-11-04`), same pin as `m0-1-workerd-local` |
| Worker `compatibilityDate` | `2026-10-01` |
| DO storage | `durableObjectStorage = (localDisk = ...)`, `enableSql = true`, run with `workerd serve --experimental` |
| Node.js (driver) | `v22.23.4` |
| Python (SQLite cross-check) | `python3` stdlib `sqlite3`, SQLite `3.53.1` |
| Ports | A `8801`, B `8802`, C `8803`, W `8804` |

Each node is its own `workerd` process with its own config and its own `localDisk` directory under `.run/data/<node>/`. Nothing is shared between processes except HTTP on `127.0.0.1`.

Files:

- `worker.js` holds `SessionDO` (the log, shipping, promotion, quarantine, and rebase) and `LeaseDO` (a TTL lease, used only by the lease variants).
- `lib.mjs` generates the capnp configs, starts and signals the `workerd` processes, and has the load writer and the log audit.
- `drive.mjs` runs the scenarios and prints `OBSERVE`, `CHECK`, and `VERDICT` lines.
- `read_sqlite.py` recomputes each log's hash from the `.sqlite` files on disk after every process has exited.

## The design under test

The data shape in each `SessionDO`:

- `events(seq PK, epoch, ts, type, payload, eid UNIQUE)` is the log. `eid` is the client's idempotency key.
- `quarantine(...)` holds entries a node had to truncate because a higher epoch wrote a different entry at that `seq`. Nothing is deleted.
- `meta.state` holds `role` (`primary`, `draining`, or `replica`), `epoch`, `primary`, and the `peers` with their `next` and `acked` cursors.

Replication is **push**. The primary's DO alarm POSTs batches of up to 256 entries to `/s/<session>/ship` on each replica. Each batch carries the primary's epoch and the `(prevSeq, prevEpoch)` of the entry before the batch, which is Raft's AppendEntries consistency check without elections. The receiver decides:

1. If the batch epoch is lower than any epoch the receiver has seen, it rejects the batch with `409 stale_epoch` and returns the newer epoch. The sender steps down on that reply.
2. If its entry at `prevSeq` has a different epoch, or it has no entry there, it replies `mismatch` with a hint, and the primary backs up one epoch per round trip.
3. It skips entries it already has with the same `(seq, epoch)`. At a `seq` where the epoch differs, it moves its whole suffix to `quarantine` and then appends.

Why push and not pull:

- The default topology is a laptop primary and a cloud copy. The laptop can dial the cloud. The cloud cannot dial a laptop behind NAT.
- A deposed primary learns of the new epoch from the reply to its own next ship. In the six explicit forced-promotion runs, the frozen old primary stepped down 4 to 11 ms after SIGCONT, from that reply alone. With pull, a deposed primary hears nothing until someone contacts it.
- The receiver's log decides the cursor, so the primary's `next` is only a hint. A crash of either side converges without bookkeeping. In run 4, B committed a batch, was SIGKILLed before the primary saw the ack, and restarted with tip 401 against the primary's view of 396. The final hashes matched, so the re-sent entries were skipped as same-epoch duplicates.

The cost of push is that after failover the cloud is the primary and must reach the laptop. The laptop has to hold an outbound connection the cloud can push over, or pull in that direction. This spike runs on localhost and does not test that.

Four rules were not in the original sketch. The first run without them failed eight checks.

1. **Each new primary writes an `epoch` event as the first entry of its epoch.** This is Raft's no-op entry. Without it, a replica the new primary had nothing to ship to never learned the new epoch, and C accepted a forged old-epoch ship after a clean hand-off. A rejoining node whose divergent tail sat past the new primary's tip was never truncated either. The marker fixes both, and it records every hand-off in the log the user can read.
2. **Epochs carry the promoting node's index.** The formula is `epoch = (floor(seen / 16) + 1) * 16 + nodeIndex`. With plain `seen + 1`, two operators force-promoting B and C at once produce two primaries at epoch 2 that never resolve (scenario 5).
3. **A deposed node quarantines its divergent tail, then rebases it.** On rejoin it re-appends the quarantined events to the new primary by `eid`. This variant was not in the brief. It turns "acked write lost" into "acked write reordered" for an append-only session log.
4. **A failure after the local append is "outcome unknown" (503), never a rejection (409).** With `ack=replicated`, B can store the entry before A learns it was deposed. Clients retry 503 and timeouts with the same `eid`, and the primary returns the existing `seq`.

## What run.sh does

`./run.sh` runs `npm ci`, kills leftover `workerd` processes from an earlier run, deletes `.run/`, starts A, B, C, and W, and runs these scenarios in order. Every scenario uses a fresh session name, so it gets fresh DOs.

- **s1, steady state.** A is the primary with replicas B and C. It receives 600 appends from 8 concurrent clients. The run compares the SHA-256 of every node's log and audits for gaps, duplicates, and lost acks.
- **s2, replica crash.** A receives 1500 appends from 4 clients. B gets SIGKILL at about 400 acks and restarts at 1000 acks. The run checks that B kept everything it acked, caught up, and is hash-identical.
- **s3h, planned hand-off under load.** A writer hammers A. `B /promote {mode: handoff}` asks A to stop taking writes, drain to B, and step down. B then takes `epoch+16`, and the writer keeps hitting A for 1 s.
- **s3 freeze variants.** A writer hammers A, then A gets SIGSTOP, which stands for a sleeping laptop or a long GC pause. B is promoted and takes 50 writes. A gets SIGCONT and is hammered for another 1.5 s. Then A rejoins as B's replica, rebases its quarantine, and the client retries every non-200 write at B with the same `eid`. The scenario runs three times:
  - `force-ack-local`: explicit forced promote, acks after the local commit.
  - `force-ack-replicated`: explicit forced promote, acks after every replica stores the entry.
  - `lease-witness-ack-local`: A holds a 1.5 s TTL lease from the third process W, and B's promote waits for that lease to expire.
- **Stale probes** run in s3h and every freeze variant. The driver forges a ship and an append that carry the old epoch at the new primary B and the replica C.
- **s6, availability.** Three sessions run with A as primary. One uses explicit epochs, one leases from B (the replica is the authority), and one leases from W. Then B and W get SIGKILL for 3 s. The run counts how long A keeps accepting writes in each session.
- **s5, double promote.** While A is frozen, B and C are both force-promoted at once, once with plain epochs and once with tagged epochs.
- **SQLite cross-check.** After SIGTERM to every process, `read_sqlite.py` recomputes each log hash from the `.sqlite` files and compares it to the hash each live node reported.

The script exits non-zero if any `CHECK` fails. Runtime is about 2 minutes. Two back-to-back runs both passed 26 of 26 checks.

## Observations

This is the full output of the last run, run 4 of 4. Runs 2 to 4 had the same logic. Run 1 is the pre-fix run described in Surprises.

```
OBSERVE workerd_version: workerd 2026-11-04
OBSERVE s1_events_acked: 600
OBSERVE s1_append_rate_per_s: 968
OBSERVE s1_replicas_converged_ms_after_last_ack: 59
OBSERVE s1_nodes: {"A":"primary/e16/tip601/edd896b14b22","B":"replica/e16/tip601/edd896b14b22","C":"replica/e16/tip601/edd896b14b22"}
CHECK ok s1 A, B, C logs hash-identical after 600 appends
CHECK ok s1 replica log has no gaps, no duplicates, every acked event {"count":601,"markers":1,"gaps":0,"dups":0,"epochRegress":0,"sent":600,"acked":600,"ackedLost":0,"lostInQuarantine":0,"rejected":0,"rejectedPresent":0,"unknown":0,"sentMissing":0,"lostEids":[]}
OBSERVE s2_B_sigkilled_at: {"primaryTip":404,"primaryViewOfBAcked":396}
OBSERVE s2_B_tip_after_restart: 401
CHECK ok s2 B kept every entry it acked before SIGKILL {"restarted":401,"ackedByB":396}
OBSERVE s2_primary_ship_errors_while_B_down: 3
OBSERVE s2_B_converged_ms_after_last_ack: 63
OBSERVE s2_nodes: {"A":"primary/e16/tip1501/50cdaef10ab2","B":"replica/e16/tip1501/50cdaef10ab2","C":"replica/e16/tip1501/50cdaef10ab2"}
CHECK ok s2 A, B, C hash-identical after B crash and catch-up
CHECK ok s2 B has 1500 events, no gaps, no duplicates, every acked event {"count":1501,"markers":1,"gaps":0,"dups":0,"epochRegress":0,"sent":1500,"acked":1500,"ackedLost":0,"lostInQuarantine":0,"rejected":0,"rejectedPresent":0,"unknown":0,"sentMissing":0,"lostEids":[]}
OBSERVE s3h_promote: {"status":200,"oldEpoch":16,"newEpoch":33,"writeUnavailableMs":27}
OBSERVE s3h_old_primary_writes: {"acked":411,"rejected":639,"ackedAfterPromote":0}
OBSERVE s3h_stale_probes: {"B":{"ship":"409:stale_epoch","append":"409:stale_epoch"},"C":{"ship":"409:stale_epoch","append":"409:stale_epoch"}}
OBSERVE s3h_nodes: {"A":"replica/e33/tip413/9813ac455839","B":"primary/e33/tip413/9813ac455839","C":"replica/e33/tip413/9813ac455839"}
CHECK ok s3h every write acked by either primary is in the log exactly once {"count":413,"markers":2,"gaps":0,"dups":0,"epochRegress":0,"sent":1050,"acked":411,"ackedLost":0,"lostInQuarantine":0,"rejected":639,"rejectedPresent":0,"unknown":0,"sentMissing":639,"lostEids":[]}
CHECK ok s3h no write the old primary rejected appears in the log
CHECK ok s3h old primary acked nothing after hand-off
CHECK ok s3h new primary and replica reject old-epoch ship and append {"B":{"ship":"409:stale_epoch","append":"409:stale_epoch"},"C":{"ship":"409:stale_epoch","append":"409:stale_epoch"}}
CHECK ok s3h A (old primary) rejoined as replica, A, B, C hash-identical, epochs never regress
OBSERVE s3forceacklocal_promote: {"status":200,"oldEpoch":16,"newEpoch":33,"promoteTookMs":4,"frozenForMs":467}
OBSERVE s3forceacklocal_old_primary_after_wake: {"role":"replica","epoch":33,"deposedBy":"ship_rejected_by_C","deposedMsAfterSigcont":10,"ackedAfterWake":9,"failedAfterWake":934}
OBSERVE s3forceacklocal_stale_ships_rejected: {"byB":0,"byC":1,"oldPrimarySawRejection":1}
OBSERVE s3forceacklocal_stale_probes: {"B":{"ship":"409:stale_epoch","append":"409:stale_epoch"},"C":{"ship":"409:stale_epoch","append":"409:stale_epoch"}}
OBSERVE s3forceacklocal_acked_writes_missing_before_rebase: {"total":56,"ackedBeforeFreeze":45,"ackedAfterWake":9,"inAQuarantine":56}
OBSERVE s3forceacklocal_rejoin: {"ms":54,"quarantinedOnA":56}
OBSERVE s3forceacklocal_rebase_and_client_retry: {"rebase":{"appended":56,"alreadyPresent":0,"failed":0},"retried":934,"retriedAlreadyPresent":0}
OBSERVE s3forceacklocal_final: {"nodes":{"A":"replica/e33/tip1300/118f6506d59e","B":"primary/e33/tip1300/118f6506d59e","C":"replica/e33/tip1300/118f6506d59e"},"sent":1298,"inLog":1298,"ackedLost":0,"dups":0}
CHECK ok s3forceacklocal new primary and replica reject old-epoch ship and append {"B":{"ship":"409:stale_epoch","append":"409:stale_epoch"},"C":{"ship":"409:stale_epoch","append":"409:stale_epoch"}}
CHECK ok s3forceacklocal before rebase: canonical log has no gaps, no duplicates, no epoch regress, no 409-rejected write; every missing acked write is in A's quarantine {"count":310,"markers":2,"gaps":0,"dups":0,"epochRegress":0,"sent":1298,"acked":364,"ackedLost":56,"lostInQuarantine":0,"rejected":934,"rejectedPresent":0,"unknown":0,"sentMissing":990}
CHECK ok s3forceacklocal after rebase and client retry: every eid ever sent is in the canonical log exactly once {"count":1300,"markers":2,"gaps":0,"dups":0,"epochRegress":0,"sent":1298,"acked":1298,"ackedLost":0,"lostInQuarantine":0,"rejected":0,"rejectedPresent":0,"unknown":0,"sentMissing":0}
CHECK ok s3forceacklocal old primary rejoined as replica, A, B, C hash-identical
OBSERVE s3forceackreplicated_promote: {"status":200,"oldEpoch":16,"newEpoch":33,"promoteTookMs":4,"frozenForMs":501}
OBSERVE s3forceackreplicated_old_primary_after_wake: {"role":"replica","epoch":33,"deposedBy":"ship_rejected_by_C","deposedMsAfterSigcont":7,"ackedAfterWake":4,"failedAfterWake":969}
OBSERVE s3forceackreplicated_stale_ships_rejected: {"byB":1,"byC":1,"oldPrimarySawRejection":2}
OBSERVE s3forceackreplicated_stale_probes: {"B":{"ship":"409:stale_epoch","append":"409:stale_epoch"},"C":{"ship":"409:stale_epoch","append":"409:stale_epoch"}}
OBSERVE s3forceackreplicated_acked_writes_missing_before_rebase: {"total":0,"ackedBeforeFreeze":0,"ackedAfterWake":0,"inAQuarantine":0}
OBSERVE s3forceackreplicated_rejoin: {"ms":55,"quarantinedOnA":4}
OBSERVE s3forceackreplicated_rebase_and_client_retry: {"rebase":{"appended":4,"alreadyPresent":0,"failed":0},"retried":969,"retriedAlreadyPresent":4}
OBSERVE s3forceackreplicated_final: {"nodes":{"A":"replica/e33/tip1325/4d18fda29fd6","B":"primary/e33/tip1325/4d18fda29fd6","C":"replica/e33/tip1325/4d18fda29fd6"},"sent":1323,"inLog":1323,"ackedLost":0,"dups":0}
CHECK ok s3forceackreplicated new primary and replica reject old-epoch ship and append {"B":{"ship":"409:stale_epoch","append":"409:stale_epoch"},"C":{"ship":"409:stale_epoch","append":"409:stale_epoch"}}
CHECK ok s3forceackreplicated before rebase: canonical log has no gaps, no duplicates, no epoch regress, no 409-rejected write; every missing acked write is in A's quarantine {"count":356,"markers":2,"gaps":0,"dups":0,"epochRegress":0,"sent":1323,"acked":354,"ackedLost":0,"lostInQuarantine":0,"rejected":965,"rejectedPresent":0,"unknown":4,"sentMissing":969}
CHECK ok s3forceackreplicated after rebase and client retry: every eid ever sent is in the canonical log exactly once {"count":1325,"markers":2,"gaps":0,"dups":0,"epochRegress":0,"sent":1323,"acked":1323,"ackedLost":0,"lostInQuarantine":0,"rejected":0,"rejectedPresent":0,"unknown":0,"sentMissing":0}
CHECK ok s3forceackreplicated old primary rejoined as replica, A, B, C hash-identical
OBSERVE s3leasewitnessacklocal_promote: {"status":200,"oldEpoch":1,"newEpoch":2,"promoteTookMs":975,"frozenForMs":1450}
OBSERVE s3leasewitnessacklocal_old_primary_after_wake: {"role":"replica","epoch":2,"deposedBy":"lease_held_by_other","deposedMsAfterSigcont":5,"ackedAfterWake":2,"failedAfterWake":963}
OBSERVE s3leasewitnessacklocal_stale_ships_rejected: {"byB":1,"byC":0,"oldPrimarySawRejection":1}
OBSERVE s3leasewitnessacklocal_stale_probes: {"B":{"ship":"409:stale_epoch","append":"409:stale_epoch"},"C":{"ship":"409:stale_epoch","append":"409:stale_epoch"}}
OBSERVE s3leasewitnessacklocal_acked_writes_missing_before_rebase: {"total":4,"ackedBeforeFreeze":2,"ackedAfterWake":2,"inAQuarantine":4}
OBSERVE s3leasewitnessacklocal_rejoin: {"ms":55,"quarantinedOnA":4}
OBSERVE s3leasewitnessacklocal_rebase_and_client_retry: {"rebase":{"appended":4,"alreadyPresent":0,"failed":0},"retried":963,"retriedAlreadyPresent":0}
OBSERVE s3leasewitnessacklocal_final: {"nodes":{"A":"replica/e2/tip1322/e9d6355960ae","B":"primary/e2/tip1322/e9d6355960ae","C":"replica/e2/tip1322/e9d6355960ae"},"sent":1320,"inLog":1320,"ackedLost":0,"dups":0}
CHECK ok s3leasewitnessacklocal new primary and replica reject old-epoch ship and append {"B":{"ship":"409:stale_epoch","append":"409:stale_epoch"},"C":{"ship":"409:stale_epoch","append":"409:stale_epoch"}}
CHECK ok s3leasewitnessacklocal before rebase: canonical log has no gaps, no duplicates, no epoch regress, no 409-rejected write; every missing acked write is in A's quarantine {"count":355,"markers":2,"gaps":0,"dups":0,"epochRegress":0,"sent":1320,"acked":357,"ackedLost":4,"lostInQuarantine":0,"rejected":963,"rejectedPresent":0,"unknown":0,"sentMissing":967}
CHECK ok s3leasewitnessacklocal after rebase and client retry: every eid ever sent is in the canonical log exactly once {"count":1322,"markers":2,"gaps":0,"dups":0,"epochRegress":0,"sent":1320,"acked":1320,"ackedLost":0,"lostInQuarantine":0,"rejected":0,"rejectedPresent":0,"unknown":0,"sentMissing":0}
CHECK ok s3leasewitnessacklocal old primary rejoined as replica, A, B, C hash-identical
OBSERVE s6-explicit_while_other_side_down_3s: {"acked":1057,"rejected":0,"firstRejectMsAfterKill":null,"firstRejectReason":null,"writableAgainMsAfterRestart":6}
OBSERVE s6-lease-on-replica_while_other_side_down_3s: {"acked":142,"rejected":375,"firstRejectMsAfterKill":675,"firstRejectReason":"authority_unreachable","writableAgainMsAfterRestart":6}
OBSERVE s6-lease-witness_while_other_side_down_3s: {"acked":148,"rejected":377,"firstRejectMsAfterKill":689,"firstRejectReason":"authority_unreachable","writableAgainMsAfterRestart":8}
CHECK ok s6 explicit-mode primary kept writing while replica was down, replica caught up after
OBSERVE s5_plain_after_double_promote: {"promotedEpochs":{"B":2,"C":2},"whenPromoteReturned":{"B":"primary/e2","C":"primary/e2"},"nodes":{"B":"primary/e2/tip122/21292c8cfb73","C":"primary/e2/tip122/018844d7c820"},"primaries":2,"dualPrimaryRejections":24,"sameSeqSameEpochDifferentEvent":21,"ackedOnB":20,"ackedOnC":20}
CHECK ok s5 plain epochs: double promote yields two primaries in the same epoch (expected break)
OBSERVE s5_tagged_after_double_promote: {"promotedEpochs":{"B":33,"C":34},"whenPromoteReturned":{"B":"replica/e34","C":"primary/e34"},"nodes":{"B":"replica/e34/tip122/853c2da8b55d","C":"primary/e34/tip122/853c2da8b55d"},"primaries":1,"dualPrimaryRejections":0,"sameSeqSameEpochDifferentEvent":0,"ackedOnB":0,"ackedOnC":20}
OBSERVE s5_tagged_converged: {"winner":"C","ackedLostBeforeRebase":0,"lostInLoserQuarantine":0,"rebase":{"appended":0,"alreadyPresent":0,"failed":0},"ackedLostAfterRebase":0,"nodes":{"A":"replica/e34/tip122/853c2da8b55d","B":"replica/e34/tip122/853c2da8b55d","C":"primary/e34/tip122/853c2da8b55d"}}
CHECK ok s5 tagged epochs: double promote leaves one primary; loser writes parked, then rebased; all nodes converge {"count":122,"markers":2,"gaps":0,"dups":0,"epochRegress":0,"sent":40,"acked":20,"ackedLost":0,"lostInQuarantine":0,"rejected":20,"rejectedPresent":0,"unknown":0,"sentMissing":20}
OBSERVE sqlite_files_hash_match_http: 23/23
CHECK ok hash computed from the SQLite files on disk equals the hash each live node reported
VERDICT: PASS seq shipping + tagged-epoch fencing replicated, caught up after SIGKILL, and every stale-epoch write was rejected; hand-off lost 0 writes, forced promote let the frozen old primary ack 56 writes that only quarantine+rebase saved (0 with ack=replicated)
```

### Spread across runs 2 to 4

| Observation | Run 2 | Run 3 | Run 4 | What bounds it |
|---|---|---|---|---|
| Hand-off write unavailability (ms) | 43 | 17 | 27 | Draining A's unshipped tail to B, plus two HTTP round trips |
| Forced promote, `ack=local`: acked writes missing before rebase | 11 | 12 | 56 | See the next row |
| ... of which acked before the freeze | 4 | 1 | 45 | Async replication lag at the instant of SIGSTOP |
| ... of which acked after wake | 5 | 9 | 9 | Requests A processed in the 7 to 11 ms before its first ship was rejected |
| Forced promote, `ack=replicated`: acked writes missing | 0 | 0 | 0 | B and C must store the entry before A acks |
| Witness lease, `ack=local`: acked writes missing | 7 | 5 | 4 | Lag at freeze, plus 1 or 2 writes whose lease check ran before SIGSTOP and whose ack went out after SIGCONT |
| Witness lease promote latency (ms) | 948 | 932 | 975 | Waits for A's 1.5 s lease to expire at W |
| Lease primary rejects writes after its authority dies (ms) | 670, 688 | 682, 688 | 675, 689 | The remaining lease validity, which is TTL minus a 20% margin since the last renewal |
| Explicit primary acks while the other side is down for 3 s | 1118 | 1113 | 1057 | Client concurrency. Nothing was rejected. |

`s1_append_rate_per_s` (945 to 1107) and the "converged" times (59 to 63 ms) are not benchmarks. The rate is bounded by 8 clients making one HTTP request per event. The convergence time is bounded by the checker's 50 ms poll interval plus hashing three logs, not by replication.

## Verdict

**PASS, with four required rules:** a marker event at the start of each epoch, epochs tagged with the node index, quarantine plus rebase on rejoin, and 503 for an unknown outcome. The four rules are listed in [The design under test](#the-design-under-test).

What held in every run:

- Replication was correct. All three logs were hash-identical after 600 and 1500 appends. A replica that got SIGKILL mid-stream kept every entry it had acked and caught up with no gaps or duplicates.
- Fencing held. Every forged or real ship and append that carried the old epoch got `409 stale_epoch` from the new primary and from the replica. The canonical log never contained an epoch regression, a gap, a duplicate `eid`, or a write the client was told was rejected.
- A planned hand-off lost nothing. The old primary acked 0 writes after the hand-off, write unavailability was 17 to 43 ms, and the old primary rejoined as a replica with an identical hash.
- The 23 per-node log hashes read from the SQLite files on disk matched the hashes the live nodes reported.

What broke:

- **"Never two writers" does not hold for forced promotion with local acks.** A deposed primary that has not yet heard of the new epoch keeps acking writes. In these runs that was 5 to 9 writes in about 10 ms after waking. It also loses its unshipped tail, which was 1 to 45 writes. Fencing keeps all of these writes out of the canonical log, which is safe, but each of them was acked. Without quarantine plus rebase, the acked writes are gone. With it, they arrive after the new primary's events, in a different order.
- **A time-based lease does not close that gap.** The witness lease still lost 1 or 2 writes acked after wake. Their lease check passed before the pause and the ack went out after it. Only fencing at the receiver (`ack=replicated`) prevented acked loss, and it did so in all three runs.
- **Plain integer epochs allow two permanent primaries.** Two simultaneous force-promotes produced B and C both at epoch 2, with 21 `seq` values holding different events under the same epoch. Neither node ever stepped down.

### Where the epoch authority lives

| Authority | Promote | Writes while the other side is unreachable | Acked writes the frozen old primary lost (before rebase) | Automatic failover |
|---|---|---|---|---|
| **User's explicit `promote`** (recommended). Hand-off by default, `force` only when the old primary is unreachable. Tagged epochs. | 4 ms (force), 17 to 43 ms (hand-off) | Yes. 1057 to 1118 acks in 3 s, 0 rejections. | Hand-off: 0. Force: 11, 12, 56, all recovered by rebase. | No |
| Witness: lease from a third `workerd` (W) | 932 to 975 ms, waiting for TTL | Stops about 690 ms after W dies | 7, 5, 4 | Possible |
| Replica as authority: A leases from B | Same code path as the witness. The freeze scenario was not run for it. | Stops about 675 ms after B dies. This means the laptop cannot write offline. | Not run | Possible |

The recommendation is the user's explicit promote. With two nodes, a lease authority has to live on the cloud side, either as a witness or as the replica itself. Either way the laptop stops writing within one TTL of losing the network, which breaks "Local: Default. Works offline." The lease bought one thing in this spike: B could promote itself after A went silent. It did not prevent acked-write loss, which only `ack=replicated` prevents. So the lease costs offline writes and buys automation.

Failure modes of the recommendation:

1. No automatic failover. If the laptop dies, a person runs `promote --force`.
2. A forced promote while the old primary is still running lets the old primary ack writes until it next contacts a node at the newer epoch. On a laptop that stays offline, that window lasts as long as the laptop is offline. Rebase recovers those events, in a new order.
3. The operator can force-promote a lagging replica. Everything the old primary had not shipped then goes through quarantine and rebase. `promote --force` should show the replica's lag before it runs.
4. Replica reads are not linearizable. A replica the new primary has not yet reached still accepts the deposed primary's entries. A phone that reads that replica can show events that later move to quarantine.
5. Rebase reorders events. That is fine for append-only `SessionDO` facts. It is wrong for compare-and-set records such as `TaskBoardDO` claims, which need `ack=replicated` or a merge rule.

### Invariants for the TLA+ model

1. **EpochUnique.** No two nodes are ever primary for the same epoch. This needs tagged epochs, or a single authority.
2. **Fencing.** Once a node has seen epoch E, it never appends an entry, through ship or through append, that arrives under an epoch lower than E.
3. **LogMatching.** If two logs both have an entry at `(seq, epoch)`, the two logs are identical up to that `seq`.
4. **EpochMonotone.** Epochs never decrease along any node's log.
5. **NoSilentLoss.** Every acked `eid` is always either in the current primary's log or in some node's quarantine. After rebase, it is in the primary's log.
6. **DurableAck.** Every `eid` acked under `ack=replicated`, and every entry the old primary held when a hand-off completed, is in the log of every later primary.
7. **EidUnique.** No `eid` appears twice in any node's `events`, across client retries and rebase.
8. **StaleWriterBound.** A deposed primary acks nothing after its first exchange with a node at a higher epoch.
9. **Convergence (liveness).** Once promotions stop and the network heals, every log becomes equal to the primary's log and every quarantine is rebased.

## Surprises

- The first run, before the four rules, failed 8 checks. The worst failure was that rejoin never converged. A peer added at `next = tip + 1` counted as caught up without ever being contacted. The epoch marker and a caught-up test based on the peer's confirmed match index (`acked`) fixed it.
- In that first run, C accepted a forged old-epoch ship after a clean hand-off, because B had nothing to ship and C still believed A was the primary.
- In the first run, a write answered `409` under `ack=replicated` was in the canonical log. The cause is inferred from the code path, not traced. B most likely stored the entry before A learned it was deposed. Either way, any failure after the local append has an unknown outcome.
- In the first run, without the promote-time epoch announcement, B under tagged epochs acked 7 writes before C deposed it. All 7 went to quarantine. With the announcement in place, B is deposed inside its own `promote` call when C is reachable (`ackedOnB: 0`). B and C acking concurrently now needs B and C partitioned from each other, which this spike cannot produce. SIGSTOP freezes a whole process, so it cannot partition two running nodes.
- `workerd` needs `globalOutbound` set to a `network` service with `allow = ["public", "private", "local"]` before a DO can `fetch` another instance on `127.0.0.1`.
- `embed` paths in the capnp config must be relative to the config file. An absolute path fails with "Couldn't read file for embed".
- DO alarms worked as the shipping loop with no extra setup. Alarm survival across a `workerd` restart is spike M0-1's question and is not retested here.

## What this changes in the architecture doc

- **§3.1 point 2.** Replace "a lease with an epoch number" with "an epoch, handed out by an explicit `promote`". Explain that a time-based lease authority would have to live in the cloud and would stop offline writes. Restate "Never two writers" as "one writer per epoch and one canonical history". A deposed primary can still ack local writes until it hears of the new epoch. Those writes are quarantined and rebased, never silently dropped.
- **§3.1 `agentctl promote`.** Hand-off is the default: fence the old primary, drain it, then promote. `--force` is for an unreachable primary only, and shows the replica's lag first. Epochs are `(round, node)` and are never a bare counter.
- **§3.1, add rejoin.** A rejoining node quarantines every entry that conflicts with the new primary's log, then rebases quarantined events by `eid`. Rebase is a per-DO-type policy. It is allowed for `SessionDO` and not allowed for `TaskBoardDO` claims.
- **§3.1, add the ack mode.** `ack=local` is the default and works offline. `ack=replicated` is per write, for events that must survive a forced promote in place, such as approvals and claims.
- **§4 event shape.** Add `eid`, a client idempotency key that is unique per object. `causation_id` is not one. Add `epoch` to the `type` list, written as the first event of each epoch.
- **§2 topology.** Push replication from the laptop needs no inbound route to the laptop. After failover to the cloud, the laptop must keep an outbound connection open so the cloud can ship to it.
- **§2 and §13 question 6.** A phone that reads a replica gets eventually consistent reads. It can show events from a deposed primary that later move to quarantine.
