#!/bin/bash
# abenv.sh BIN OUT SHOT FRAME ENVVAR: the same still from one binary, twice without ENVVAR=1 (b1, b2) and twice with it
# (a1, a2), alternating; then each pair's difference: max, % of pixels off by more than 2 levels, mean.
set -uo pipefail
bin=$1; out=$2; shot=$3; f=$4; var=$5; mkdir -p "$out"
cd ~/Documents/raea/raea/projects/halcyon-motel
for run in a1 b1 a2 b2; do
  case $run in a*) e="$var=1";; *) e="RAEA_AB_NOOP=1";; esac
  env "$e" "$bin" render compositions/reel.tsx --composition "shot-$shot" --frame "$f" -o "$out/$run.png" >"$out/$run.log" 2>&1 || echo "$run failed: $(grep -v WARN "$out/$run.log" | tail -1)"
done
"${PY:-python3}" -I - "$out" <<'E'
import sys, numpy as np
from PIL import Image
o = sys.argv[1]
L = lambda n: np.asarray(Image.open(f"{o}/{n}.png").convert("RGB")).astype(int)
for x, y in [("a1", "a2"), ("b1", "b2"), ("a1", "b1"), ("a2", "b2")]:
    d = np.abs(L(x) - L(y)).max(2)
    print(f"{x}/{y} max {d.max()} px>2 {100 * (d > 2).mean():.4f}% mean {np.abs(L(x) - L(y)).mean():.4f}")
E
