#!/usr/bin/env bash
# Render every reel spec (or the ones named) into R8/reels/. Needs the CAD IDE daemon on :4173.
# usage: bash render-all.sh [specs/01-*.mjs ...]
set -u
specs=(); for a in "$@"; do specs+=("$(realpath "$a")"); done
cd "$(dirname "$0")"
OUT=../../../R8/reels
FRAMES=${FRAMES:-${TMPDIR:-/tmp}/cadide-reel-frames}
mkdir -p "$OUT"
[ ${#specs[@]} -eq 0 ] && specs=(specs/[0-9]*.mjs)
for s in "${specs[@]}"; do
  n=$(basename "$s" .mjs)
  echo "== $n"
  node reel.mjs "$s" "$FRAMES/$n" "$OUT/$n.mp4" 2>&1 | grep --line-buffered -vE "^\s+at " || echo "FAILED $n"
  rm -rf "$FRAMES/$n"
done
