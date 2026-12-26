# Incarnation lifecycle

[src/lib.rt](src/lib.rt) ports the [Rust lifecycle table](../../../crates/nestd-core/src/lifecycle.rs). The reported state is the index in Rust's `STATES`. VM values are absent (0), running (1), then paused by suspend, archive, checkpoint or fence (2–5). Initialize a new incarnation with state and before both creating (0) or restoring (1), VM absent. To resynchronize with an observed state set both state fields to that value and use `follow_vm`.

| Input | Effect |
| --- | --- |
| 0 | Start |
| 1–4, 5–8 | Pause, unpause in holder order |
| 9–11 | Stop, ran, boot failed |
| 12–15 | Suspend, land, roll back, resume |
| 16–18 | Archive, land, roll back |
| 19–20 | Fence, destroy |

The checked contracts include bounds preservation on valid rows, unchanged rows on refusal, suspend and resume prerequisites, exit classification and constraints on admission. Fencing preserves the **reported** fenced state until destroy. The Rust shadow machine permits a late unpause over a fence (H-B4) and some same-epoch supersessions (H-B2). This compatibility port preserves both. It should never be used alone to authorize a VM start, resume or eviction.

Run `./check.sh` with the parent project's compiler and source environment. The unproved executable and a Rust oracle compare 12,600 transitions (all states × VMs × pre-archive states × inputs), 1,260 resynchronizations, 10 exits and 640 admissions (epoch samples 0, 1, 2 and `u64::MAX`). The oracle compiles the actual Rust module with a driver appended for access to private state. The tests establish agreement on those inputs. The library theorem separately checks its source contracts. With the shared logic cache prepared, `./mutate.sh` verifies the baseline and checks that permitting a running VM to land a suspension fails the specific contract.
