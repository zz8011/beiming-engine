#!/bin/bash
# memprobe.sh ID FRAME OUTDIR: one still of shot ID with raea's start-up memory marks, and the process's footprint by
# category every 3 s (macOS footprint), the largest snapshot kept whole. RAEA_BIN: the binary (a copy, never target/).
set -uo pipefail
id=$1; frame=$2; out=$3
cd ~/Documents/raea/raea/projects/halcyon-motel
mkdir -p "$out"
RAEA_MEM_MARKS=1 "${RAEA_BIN:-$HOME/raea/target/release/raea}" render compositions/reel.tsx --composition "shot-$id" --frame "$frame" -o "$out/still.png" >"$out/render.log" 2>&1 &
pid=$!
best=0
while kill -0 "$pid" 2>/dev/null; do
  f=$(footprint -p "$pid" -f bytes 2>/dev/null)
  tot=$(echo "$f" | grep -m1 -oE "Footprint: [0-9]+" | grep -oE "[0-9]+" || echo 0)
  echo "$(date +%T) $((tot / 1048576)) MB" >>"$out/timeline.txt"
  if [ "${tot:-0}" -gt "$best" ]; then best=$tot; echo "$f" >"$out/peak.txt"; footprint -p "$pid" -v -f bytes >"$out/peak-regions.txt" 2>/dev/null; fi
  sleep 3
done
wait "$pid"; echo "exit $? peak $((best / 1048576)) MB"
grep mem_mark "$out/render.log" | head -40
