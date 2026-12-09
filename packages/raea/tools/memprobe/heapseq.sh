#!/bin/bash
# heapseq.sh BIN OUTDIR [MARK]: the sequence of halcyon r109 with malloc stack logging (live allocations only); once raea
# prints MARK (default the last warm-up update) and 20 s more, the live heap's call tree is written to OUTDIR/tree.txt
# (malloc_history -callTree), then the render stopped. WAIT=S waits S seconds after MARK (20); tools/memprobe/holders.py OUTDIR/tree.txt ranks the holders.
set -uo pipefail
bin=$1; out=$2; mark=${3:-"engine: warm-up update 7"}; mkdir -p "$out"
cd ~/Documents/raea/raea/projects/halcyon-motel
MallocStackLogging=lite RAEA_MEM_MARKS=1 "$bin" render compositions/reel.tsx --composition shot-r109 -o "$out/seq/" >"$out/render.log" 2>&1 &
pid=$!
until grep -q "$mark" "$out/render.log" 2>/dev/null || ! kill -0 "$pid" 2>/dev/null; do sleep 1; done
sleep "${WAIT:-20}"
if kill -0 "$pid" 2>/dev/null; then
  footprint -p "$pid" 2>/dev/null | head -30 >"$out/footprint.txt"
  kill -STOP "$pid"
  malloc_history "$pid" -callTree >"$out/tree.txt" 2>"$out/tree.err"
  echo "tree: $(wc -c <"$out/tree.txt") bytes at $(grep mem_mark "$out/render.log" | tail -1)"
  kill -9 "$pid"
else
  echo "render ended first: $(grep -v WARN "$out/render.log" | tail -1)"
fi
