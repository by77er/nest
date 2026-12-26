#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
# Remove only the publication check. A failed build for any other reason fails this test.
sed '/if live && outcome == 1 && !published/d' src/lib.rt > "$out/broken.rt"
if bash ../lease/prove.sh pressure "$out/broken.rt" "$out" --antt Lib.antt=proofs/Lib.antt > "$out/log" 2>&1; then
  echo "Bad publication gate passed verification" >&2
  exit 1
fi
grep -F 'goal returns-clause-unnamed-3' "$out/log" | grep -Fq 'published ≡ true' || { cat "$out/log" >&2; exit 1; }
echo "Removing the publication gate failed its safety proof as expected."
