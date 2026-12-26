#!/usr/bin/env bash
# Rattle requires an x86-64-v3 Linux host. The runtime driver uses a local directory.
set -euo pipefail
cd "$(dirname "$0")"
export RATTLE=${RATTLE:-$(command -v rattle)}
: "${RATTLE_SRC:?path to the pinned checkout rattle directory}"
test "$(git -C "$RATTLE_SRC" rev-parse HEAD)" = 3237c1496bb7566637d2bacf51c67d8c984d4e56
echo "f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0  $RATTLE" | sha256sum -c
mkdir -p out
export TMPDIR="$PWD/out"
bash lease/prepare.sh
for part in lease lifecycle incarnation pressure; do
    echo "Checking $part contracts and typing"
    bash lease/prove.sh "$part" "$part/src/lib.rt" out --antt "Lib.antt=$part/proofs/Lib.antt"
done
echo "Checking and running the proof-linked smoke program"
bash verdict.sh
bash lifecycle/mutate.sh
bash pressure/mutate.sh
bash lease/differential.sh
bash lifecycle/check.sh
python3 incarnation/compare.py
bash build.sh
timeout 30s python3 host/test.py -v
