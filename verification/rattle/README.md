# Nest host in Rattle

A runnable, single-sandbox experiment against [nestd-core](../../crates/nestd-core/src/) at Nest `f680c19`. The [host](host/src/main.rt) consumes supervisor events, serializes access to a local disk, publishes a recovery point and fences expired incarnations. The [suspension design](../../docs/verification/pressure/) motivates the added publication check.

## What was checked

| Area | Checked contract or test | Rust comparisons |
| --- | --- | ---: |
| [Lease](lease/) | Exact minimum of both remaining clocks and 250 ms, including expiry | 121 |
| [Lifecycle](lifecycle/) | State bounds, rejection, VM exit, pause ownership prerequisites and fencing properties | 14,510 |
| [Incarnation](incarnation/) | Tombstone monotonicity, recovery and salvage decisions, capped backoff | 685 |
| [Suspension](pressure/src/lib.rt) | Stop authorization requires positive clocks, matching epoch and request, pause, freeze, published head and positive acknowledgement | New policy |
| [Host tests](host/test.py) | Seven subprocess checks including SIGKILL after publication, locking, stale replies, rollback, missing files and salvage conflicts | Local I/O |

The libraries have 19 total functions. Rattle checks their stated postconditions over the parameter types. The lifecycle contracts are partial specifications of the Rust behavior. The oracles compile the actual Rust sources to test agreement on 15,316 cases. Agreement includes the lifecycle table's known H-B2 and H-B4 behavior. Keep the table advisory in a production integration.

There are two binaries. [verdict.sh](verdict.sh) combines the four pure modules into a single crate with a [fixed example](pressure/smoke.rt). Rattle's theorem and verdict steps produce `out/suspend`, with no foreign calls or added axioms. Its exit status is proved to be zero. [build.sh](build.sh) builds the interactive `out/nest-host` using the same sources and the Rust dialect of Rattle for the shell. That build and the comparison drivers use `--unproved`. The proof does not cover the interactive binary, its I/O, input authenticity or an arbitrary sequence of events.

## Reproduce

Use Linux x86-64-v3, Bash, Git, curl, Python 3, GNU coreutils and Rust with edition 2024. From this directory download the [unofficial compiler](https://rattle.bitcru.sh/) and [matching upstream sources](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56). Use a fresh directory for the tools.

```sh
rev=3237c1496bb7566637d2bacf51c67d8c984d4e56
tools=$(mktemp -d)
export RATTLE="$tools/rattle" RATTLE_SRC="$tools/source/rattle"
curl -fsSL "https://rattle.bitcru.sh/builds/$rev/rattle" -o "$RATTLE"
echo "f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0  $RATTLE" | sha256sum -c
chmod +x "$RATTLE"
git clone https://github.com/anthropics/rattle.git "$tools/source"
git -C "$tools/source" checkout --detach "$rev"
./check.sh
```

The script prepares the checked logic, verifies each library, runs the verdict example, deliberately breaks two safety guards and expects the relevant proof failures, then runs the comparisons and process tests. The first build creates a local cache. Use a separate absolute `LOGIC_CACHE` path for a different checkout. Run one check at a time per cache.

## Try a recovery

Only use a new, private directory with trusted inputs. The local driver writes files under its current directory. Each line has an operation, epoch, remaining monotonic and boot-clock milliseconds, request number and optional single-line payload. Use single spaces between fields. The payload stands in for the entire disk.

```sh
host=$PWD/out/nest-host
sandbox=$(mktemp -d)
(
  cd "$sandbox" || exit 1
  "$host" init 1 <<'TRACE'
write 1 900 900 0 shared workspace
begin 1 800 800 1
publish 1 700 700 1
timeout 1 600 600 1
ack 1 500 500 1
wake 1 400 400 0
read 1 300 300 0
TRACE
  echo 'read 2 200 200 0' | "$host" restore 2
)
```

Both reads should print `data shared workspace`. A new attempt needs a higher request number. A new process needs a higher epoch. An explicit `abort` before publication rolls back. A timeout retains the pause. A matching `ack` after publication permits stop. Either clock reaching zero on a current event or a `fence` ends authority. Clock observations arrive with events, so silence never triggers a watchdog in this driver.

The directory lock excludes a second cooperating driver. Publishing syncs a temporary file, renames it over `head` and syncs the directory before replying. Recovery loads the head, keeping a divergent live disk in `salvage-EPOCH`. A failed restore never initializes a fresh disk. Local bytes cannot survive losing the host. A crash during first initialization can require manual reconciliation.

## Boundary for a live trial

This driver uses no Firecracker, FleetDO, remote object store, guest agent or Claude credentials. A production host needs an independent watchdog, a real freeze acknowledgement, immutable generation identity, fencing across machines and a checked mapping from I/O completions to the decision inputs. First replay real Nest event traces in shadow mode, including delayed replies after fencing. A fresh lease observation and a durable receipt must refer to the same incarnation and disk cut. A Boolean supplied by the shell alone cannot establish either fact.
