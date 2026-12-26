#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
here=$PWD
mkdir -p out
cd "${RATTLE_SRC:?set RATTLE_SRC to the pinned checkout rattle directory}"
"${RATTLE:-rattle}" build --unproved --threads 2 --crate-name host --output "$here/out/nest-host" \
  --library-crates core,os,access,heap,global,alloc,std \
  core=library/core/src/lib.rt os=library/os/src/lib.rt,core \
  access=library/access/src/lib.rt,core,os heap=library/heap/src/lib.rt,core,access,os \
  global=library/global/src/lib.rt,core alloc=library/alloc/src/lib.rt,core,global \
  std=library/std/src/lib.rt,core,access,alloc,global,heap,os \
  lease="$here/lease/src/lib.rt" lifecycle="$here/lifecycle/src/lib.rt" \
  incarnation="$here/incarnation/src/lib.rt" pressure="$here/pressure/src/lib.rt" \
  host="$here/host/src/main.rt",core,std,lease,lifecycle,incarnation,pressure
