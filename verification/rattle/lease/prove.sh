#!/usr/bin/env bash
# Usage: prove.sh CRATE ROOT OUTPUT_DIR [--antt Lib.antt=proofs/Lib.antt ...]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cache=${LOGIC_CACHE:-$here/.local}
name=$1
root=$2
out=$3
shift 3
mkdir -p "$out"
mapfile -t args <"$cache/args"
opts=(--crate-name "$name" --logic-hashes "$cache/hashes" "${args[@]}" --threads 2 --checked-logic "$cache/checked")
"${RATTLE:-rattle}" theorem "${opts[@]}" --output "$out/$name.theorem" "$root" "$@"
"${RATTLE:-rattle}" typing "${opts[@]}" --output "$out/$name.typing" "$out/$name.theorem"
