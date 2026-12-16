#!/usr/bin/env bash
# Render a reel with automatic resume after a browser/GPU crash. usage: render-safe.sh spec.mjs framesDir out.mp4 [extra reel.mjs args]
cd "$(dirname "$0")"
spec=$1; frames=$2; out=$3; shift 3
node reel.mjs "$spec" "$frames" "$out" "$@" && exit 0
for i in 1 2 3 4 5 6; do
  echo "== retry $i"; sleep 5
  node reel.mjs "$spec" "$frames" "$out" --resume "$@" && exit 0
done
exit 1
