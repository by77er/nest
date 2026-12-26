#!/usr/bin/env bash
# Reproduce the pinned Rattle checkout's logic input and checked cache.
set -euo pipefail
export LC_ALL=C
here=$(cd "$(dirname "$0")" && pwd)
cache=${LOGIC_CACHE:-$here/.local}
mkdir -p "$cache"
cache=$(realpath "$cache")
source_dir=${RATTLE_SRC:?set RATTLE_SRC to the pinned checkout rattle directory}
# The model generator appends declarations. Recreate only our own temporary
# table, and leave the cache untouched if generation fails.
generated=$(mktemp -d "$cache/table.XXXXXXXX")
trap 'rm -rf "$generated"' EXIT
(cd "$source_dir"; source bootstrap/steps.sh; write_call_table "$generated/src")
if [[ ! -e "$cache/table" ]]; then
    mv -T "$generated" "$cache/table"
elif ! diff -qr "$generated" "$cache/table" >/dev/null; then
    echo 'The call table changed. Choose a fresh LOGIC_CACHE directory.' >&2
    exit 1
fi
python3 "$here/logic.py" "$source_dir" "$cache"
mapfile -t args <"$cache/args"
"${RATTLE:-rattle}" logic --crate-name low --logic-hashes "$cache/hashes" "${args[@]}" --threads 3 --output "$cache/checked"
