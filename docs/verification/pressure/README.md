# Persistence under memory pressure

**Design investigation, 2026-12-26.** A planned eviction should release RAM only after Nest can cold-boot the same sandbox from a durable disk generation covering the final quiescent cut. Processes, application buffers and guest RAM are outside this contract. A sudden death can lose writes since the last committed cut. Keep the cell's 100% placement rule while testing.

## Evidence and limits

Run from the repo root.

```sh
TLC_WORKERS=2 TLC_JAVA_OPTS=-Xmx1g verification/run.sh --only tla --spec pressure
cargo test --locked -p nestd --test host suspend_
```

[Pressure.tla](../../../verification/tla/pressure/Pressure.tla) explores one guest, one lease that can be fenced, two attempts, two ordered writes, one queued wake and one coordinator reset. A write increments a version. The head starts at version zero. Publication, CAS, reply and stop are separate steps. Receipt can be lost by rollback after CAS. A reset forgets a receipt and re-reads the durable outcome. A crash terminates the trace at the last head. The safe configuration checks equality at planned stop and restore, plus authority at stop. TLC explored 1,198 distinct states.

- The early stop, missing disk, stale reply, ignored flush and post-flush writer variants each lose a write. The stale lease variant violates authority. The crash check finds an uncommitted write immediately lost on host death.
- The reachability configuration finds a restore after lost acknowledgement, reset and two writes. These expected failures are checked by name in [expect.tsv](../../../verification/tla/pressure/expect.tsv).
- Assumptions include durable atomic CAS, readable published objects, a trustworthy freeze and an ordered version per cut. A matching replay with identical bytes is abstracted as approval of the current cut. The model does not prove progress, lease transfer, wake delivery, object GC, memory thresholds, transport ordering or the running implementation. The crash transition deliberately assumes no salvage. See also [host drain](../host-drain/) and [lease verification](../sandbox-lease/).

## Conformance at 121a92b and branch changes

| Action | Source and gap |
| --- | --- |
| Start, freeze, flush | `crates/nestd/src/host.rs:2026–2079` serializes suspend behind commits. Guest preparation errors are ignored. `crates/nest-guest/src/control.rs:108–116` and `sys.rs:106` use sync without error reporting or a filesystem freeze. A guest can write between sync and pause. |
| Publish, missing | `host.rs:2778–2786,2812–2817` formerly returned success on an absent disk, even after a newer write. The branch now requires the suspend scan to open the disk. `suspend_requires_a_readable_current_disk` in `crates/nestd/tests/host.rs` failed on the old path. It checks rollback and the retry's stored bytes. |
| Commit, receive, replay | `control-plane/src/do/sandbox.ts:1135–1180` saves the decision by request ID. `src/lib/sandbox-lease.ts:226–238` checks host, epoch and parent. `host.rs:2795–2806,2891–2971` re-asks then compares manifests. `suspend_after_lost_reply_restores_the_post_rollback_write` restores the second write through the local object store with a fake VM and mock Fleet. |
| Stop, rollback, fence | `host.rs:2037–2054,2082–2105` checks fencing before stop and normally resumes on failure. Lease rejection fences. The model treats the authority check and stop as one decision. The actual stop awaits I/O. |
| Wake, restore | `control-plane/src/do/fleet.ts:1256–1288` excludes pending resumes from moves. `sandbox.ts:1081–1088` checks restore eligibility. The model collapses the cold boot and binding refresh. |
| Crash | `host.rs:1862–1885` fences a dead VMM. Salvage from a previous epoch can become an orphan. The head remains authoritative. |

## Implementation order and acceptance checks

1. **Make a cut trustworthy.** Negotiate a guest capability for bounded filesystem freeze with error reporting. Refuse pressure suspension on older guests. Drain new hands calls, stop accepting writes, flush and freeze each writable guest filesystem, pause the VMM and sync the backing file. Hold quiescence through publication and the durable decision. A guest watchdog must not thaw before the pause without invalidating the attempt. On failure thaw and reopen only under the current lease. Fence on uncertain ownership. Never treat a timeout as proof of failure or success.
2. **Bound exposure.** Give SandboxDO a durable periodic deadline shared with turn-end coalescing. Start at 60 seconds while running, with jitter and one in-flight cut. No first head means no eligibility for voluntary eviction. Track the age of the last successful cut separately from request time. On repeated failure close admission and alert. A timer cannot guarantee a 60-second recovery point during partitions. Zero loss on arbitrary OOM would require synchronous off-host durability before acknowledging writes.
3. **Keep the policy local and bounded.** Sample host MemAvailable, memory PSI and per-VMM cgroup usage and events locally. Reserve measured peak checkpoint scratch memory and room for growth during p99 suspend latency. Stop new placement first. Run one disk-only suspension at a time, preferring idle guests with recent heads and high reclaimable memory. Use a lower pressure threshold for reopening, a cooldown per guest and no credit for RAM until observed free. If growth outruns checkpointing, retain the placement cap. Guest cgroup OOM and host OOM are separate failure modes.
4. **Use the existing lease path.** Persist an intent keyed by sandbox, epoch and attempt. Queue wakes while suspending. Require a current committed head matching the cut, then stop and report suspended through the existing path. Keep the sandbox ID and agent slots. Resume or re-place from that generation, refresh gateway bindings and surface interrupted tools. Do not replay non-idempotent commands automatically. An expired owner may salvage but cannot promote an orphan. The application must retain failed trials for inspection instead of issuing an unconditional DELETE.
5. **Gate rollout on evidence.** On a disposable KVM host write numbered, checksummed records while two agents share one guest. Inject failed flush, object upload failure, response loss, restart at each await, wake racing suspension, lease loss, SIGKILL and host loss. Cold-restore on a different host without local cache. Check the final frozen sequence on planned stops, the last committed sequence on crashes, one live writer, both agents reconnecting, and no silent fresh boot. Record rollback bytes, oldest head age, pause and restore p99, peak memory and repeat evictions. Measure first with decisions logged only. Reject any planned loss, stale owner, stranded wake or inability to finish under pressure before raising the cap.
