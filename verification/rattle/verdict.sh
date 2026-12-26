#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
cache=${LOGIC_CACHE:-$PWD/lease/.local}
mapfile -t args <"$cache/args"
opts=(--crate-name suspend --logic-hashes "$cache/hashes" "${args[@]}" --checked-logic "$cache/checked")
mkdir -p out
{
  echo '#![targets("x86_64-linux")]'
  echo '#![total]'
  for module in lease lifecycle incarnation pressure; do
    sed -e "\|^//!|d" -e "/^#!/d" "$module/src/lib.rt"
  done
  cat pressure/smoke.rt
} >out/main.rt
"${RATTLE:-rattle}" theorem "${opts[@]}" --output out/suspend.theorem out/main.rt --antt Lib.antt=pressure/proofs/Lib.antt
"${RATTLE:-rattle}" verdict "${opts[@]}" --output out/suspend out/suspend.theorem
out/suspend
