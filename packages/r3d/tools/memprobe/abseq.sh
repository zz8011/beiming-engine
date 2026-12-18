#!/bin/bash
# abseq.sh OUT SHOT BIN_A BIN_B: shot SHOT as a sequence from each binary (one at a time), then each 8th frame's
# difference (% of pixels off by more than 2 levels and by more than 16, mean), A's and B's peak footprint; the frames
# removed after.
set -uo pipefail
out=$1; shot=$2; a=$3; b=$4; mkdir -p "$out"
cd ~/Documents/raea/raea/projects/halcyon-motel
for side in a b; do
  bin=$a; [ "$side" = b ] && bin=$b
  RAEA_MEM_MARKS=1 "$bin" render compositions/reel.tsx --composition "shot-$shot" -o "$out/$side/" >"$out/$side.log" 2>&1 &
  pid=$!; peak=0
  while kill -0 "$pid" 2>/dev/null; do
    mb=$(footprint -p "$pid" -f bytes 2>/dev/null | awk '/Footprint:/ { for (i = 1; i <= NF; i++) if ($i == "Footprint:") print int($(i + 1) / 1048576) }')
    [ -n "$mb" ] && [ "$mb" -gt "$peak" ] && peak=$mb
    sleep 2
  done
  wait "$pid"; echo "$side exit $? peak ${peak} MB $(grep -c '' <(ls "$out/$side" 2>/dev/null)) files"
done
"${PY:-python3}" -I - "$out" <<'E'
import sys, os, numpy as np
from PIL import Image
o = sys.argv[1]
fs = sorted(f for f in os.listdir(f"{o}/a") if f.startswith("frame-") and os.path.exists(f"{o}/b/{f}"))
for f in fs[::8]:
    x = np.asarray(Image.open(f"{o}/a/{f}").convert("RGB")).astype(int); y = np.asarray(Image.open(f"{o}/b/{f}").convert("RGB")).astype(int)
    d = np.abs(x - y).max(2)
    print(f"{f} px>2 {100*(d>2).mean():.3f}% px>16 {100*(d>16).mean():.4f}% mean {np.abs(x-y).mean():.3f}")
E
for side in a b; do d="$out/$side"; mkdir -p "$out/keep-$side"; for f in 00000 00048 00088; do cp "$d/frame-$f.png" "$out/keep-$side/" 2>/dev/null; done; rm -rf "${d:?}"; done
