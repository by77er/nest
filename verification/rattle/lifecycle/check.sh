#!/usr/bin/env bash
# RATTLE_SRC points to the Rattle subdirectory with library/, not the repository root.
set -euo pipefail
cd "$(dirname "$0")"
here=$PWD
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
(
  cd "${RATTLE_SRC:?set RATTLE_SRC to the directory containing library}"
  "${RATTLE:-rattle}" build --unproved --threads 2 --crate-name driver --output "$out/driver" \
    --library-crates core,os,access,heap,global,alloc,std \
    core=library/core/src/lib.rt os=library/os/src/lib.rt,core \
    access=library/access/src/lib.rt,core,os heap=library/heap/src/lib.rt,core,access,os \
    global=library/global/src/lib.rt,core alloc=library/alloc/src/lib.rt,core,global \
    std=library/std/src/lib.rt,core,access,alloc,global,heap,os \
    lifecycle="$here/src/lib.rt",core driver="$here/src/main.rt",core,std,lifecycle
)
# Rust oracle lives in the same module to exercise even private pre-archive state.
cat ../../../crates/nestd-core/src/lifecycle.rs oracle.rs > "$out/reference.rs"
rustc --edition=2024 "$out/reference.rs" -o "$out/reference"
"$out/reference" > "$out/expected"
"$out/driver" > "$out/actual"
diff -u "$out/expected" "$out/actual"
echo "Lifecycle matched Rust on $(wc -l < "$out/actual") cases."
