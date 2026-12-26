#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
src=${RATTLE_SRC:?set RATTLE_SRC to the pinned checkout rattle directory}
rattle=${RATTLE:-rattle}
here=$PWD
mkdir -p .local
rustc --edition=2024 oracle.rs -o .local/oracle
.local/oracle >.local/expected
(
 cd "$src"
 "$rattle" build --unproved --threads 2 --crate-name driver --output "$here/.local/driver" \
   --library-crates core,os,access,heap,global,alloc,std \
   core=library/core/src/lib.rt os=library/os/src/lib.rt,core access=library/access/src/lib.rt,core,os \
   heap=library/heap/src/lib.rt,core,access,os global=library/global/src/lib.rt,core \
   alloc=library/alloc/src/lib.rt,core,global std=library/std/src/lib.rt,core,access,alloc,global,heap,os \
   lease="$here/src/lib.rt",core driver="$here/driver.rt",core,std,lease
)
.local/driver >.local/actual
diff -u .local/expected .local/actual
echo "Lease parity: $(wc -l <.local/actual) inputs"
