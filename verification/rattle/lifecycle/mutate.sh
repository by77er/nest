#!/usr/bin/env bash
# The unmodified library must verify first. Require the *specific* failed proof.
set -euo pipefail
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
bash ../lease/prove.sh lifecycle src/lib.rt "$out/base" --antt Lib.antt=proofs/Lib.antt
sed 's/if vm != 0 && vm != 2/if vm != 0 \&\& vm != 1/' src/lib.rt > "$out/broken.rt"
if bash ../lease/prove.sh lifecycle "$out/broken.rt" "$out/broken" --antt Lib.antt=proofs/Lib.antt > "$out/log" 2>&1; then
  echo "suspend accepted a running VM" >&2
  exit 1
fi
grep -F 'goal returns-then-input-eq13-clause-unnamed-2' "$out/log" || { cat "$out/log" >&2; exit 1; }
