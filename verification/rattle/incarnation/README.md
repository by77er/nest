# Incarnation decisions

[The Rust original](../../../crates/nestd-core/src/incarnation.rs) owns the behavior. [This port](src/lib.rt) gives eleven total functions explicit postconditions. Their inputs are values the host already obtained. The proofs assume the caller uses the right sandbox, passes accurate tags and compares disk manifests correctly. They do not cover map storage, path parsing, clocks or I/O.

- A missing tombstone uses a false presence bit. Epoch zero is valid. A fence raises or preserves the recorded maximum. Running at the tombstone epoch cannot prune it. Destroying at that same epoch can.
- Metadata version and disposition use the tags documented in the source. The caller keeps the original unsupported version, where Rust carries that value inside the enum.
- Retire delays are nanoseconds. Saturating a larger Rust duration at the largest unsigned 64-bit value preserves the five-minute result.
- The host may silently discard an incarnation only when its disk is clean and no commit reply is outstanding. Skipping salvage requires a matching existing head.

## Evidence

Run `python3 compare.py` here with `rustc` and `rattle` on PATH or set `RUSTC` and `RATTLE` to their executable paths. The oracle imports Nest's actual Rust source and generates 685 comparisons including all flag combinations, epoch boundaries and delays around the cap. This is a separate unproved executable test.

The Rattle theorem and typing steps check the function contracts using [the proof tactic](proofs/Lib.antt). A negative control changes `fenced < running` to `fenced <= running` only in the implementation. The checker rejected that variant at `run_prunes` with both epochs zero.
