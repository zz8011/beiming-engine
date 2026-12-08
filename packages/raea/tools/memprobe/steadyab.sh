#!/bin/bash
# steadyab.sh BIN OUT SHOT FRAME ENVVAR: `raea light steady` on one held frame, with ENVVAR=1 (a) and without (b): each
# side's boiling and its frames, so the last held frame of each can be compared.
set -uo pipefail
bin=$1; out=$2; shot=$3; f=$4; var=$5; mkdir -p "$out"
cd ~/Documents/raea/raea/projects/halcyon-motel
for side in a b; do
  case $side in a) e="$var=1";; *) e="RAEA_AB_NOOP=1";; esac
  env "$e" "$bin" light steady compositions/reel.tsx --composition "shot-$shot" --frame "$f" --frames 96 -o "$out/$side" >"$out/$side.log" 2>&1
  echo "$side ($e) exit $?: $(grep -vE 'WARN|^\s*$' "$out/$side.log" | tail -3 | tr '\n' ' ' | cut -c1-400)"
done
