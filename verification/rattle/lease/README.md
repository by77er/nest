# Lease watchdog

The [ported function](src/lib.rt) takes the milliseconds remaining on the monotonic clock and the boot clock. The latter includes time spent suspended. The caller must supply zero once either deadline passes and act on the returned decision. A zero result means fence immediately. A positive result is the next check delay.

The contract proves that the delay is the smaller remaining lease, capped at 250 ms, for every pair of unsigned 64-bit inputs. Its clauses state expiration in each clock, positivity when both permit running, and each upper bound. It does not cover clock reads, scheduling delays, renewal handling or delivery of the fence.

## Reproduction

Use the Rattle source matching the compiler. Set `RATTLE_SRC` to its `rattle/` directory containing `library/`, with the sibling `antt/` and `x86-model/` trees intact. Put `rattle` on PATH or export `RATTLE` as an absolute path. From this directory run

```sh
./prepare.sh
./prove.sh lease src/lib.rt .local --antt Lib.antt=proofs/Lib.antt
./differential.sh
```

The preparation step builds the logic cache shared by the other experiments. It follows the pinned checkout's Bazel source order, generates the Linux call table with the upstream bootstrap function, and runs the upstream hashing script. Use a fresh absolute `LOGIC_CACHE` directory if you change toolchains. The proof script requires the theorem and typing checks to succeed. The negative control changes the implementation's `<=` to `>=` to select the later deadline. The checker rejected that version at `check`.

The differential test builds a separate unproved printing driver and a Rust oracle importing [the actual host decision](../../../crates/nestd-core/src/lease.rs). It compares all 121 combinations of eleven durations including zero, both sides of the recheck cap and the maximum value of a 64-bit unsigned integer.
