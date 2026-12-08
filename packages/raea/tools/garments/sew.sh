#!/bin/bash
# One sewn garment for SOMA (docs/character.feature CH45c): a design from words (the garment model) or from the plain
# base, settings changed by path, cut to SOMA, draped on the GPU and baked to a skinned glb. `raea make clothes make` runs it.
#   tools/garments/sew.sh OUT_DIR NAME "WORDS" [--plain] [--set PATH=VALUE]... [--colour #rrggbb] [--cloth wool|serge|cotton|felt] [--design FILE] [--panels '{"collar": "#rrggbb"}']
# (--cloth: the cloth's weave, fuzz and sheen as maps in the cut's UVs, fabric.py; without it a plain colour. --design: a
# saved design.yaml to start from, instead of the words or the plain base. --panels: pieces whose names hold a key in
# their own colour, bake_batch.py's PANELS)
# Needs GARMENTCODE, GARMENT_PY (README.md), GARMENT_MODEL (the words model, unless --plain) and GARMENT_SDF (the body
# as a distance grid, sdf_igl.py); SOMA_BODY is the body it is baked on, GARMENT_MEASURES its measurements in
# GarmentCode's terms (soma_measure.py; soma.yaml, the template's, unless given: a body of another build, body.py
# SHAPE=..., is cut for by its own, its distance grid and its body.glb). Writes OUT_DIR/NAME/: design.yaml, NAME.glb,
# NAME.drape.json, NAME.bake.json, caption.txt. Prints lines starting "sew: ". $0, about 30 s.
set -euo pipefail
T=$(cd "$(dirname "$0")" && pwd)
GC=${GARMENTCODE:?a GarmentCode clone, see tools/garments/README.md}
PY=${GARMENT_PY:?the venv python, see tools/garments/README.md}
SDF=${GARMENT_SDF:-$HOME/.cache/raea-garments/soma_sdf.npz}
BODY=${SOMA_BODY:-$HOME/.local/share/raea-models/soma/body/body.glb}
MEAS=${GARMENT_MEASURES:-$T/soma.yaml}
OUT=${1:?out dir}; n=${2:?name}; words=${3:-}; shift 3 || true
PLAIN=0; SETS=(); COLOUR=; CLOTH=; DESIGN=; PANELS=
while [ $# -gt 0 ]; do
  case "$1" in
    --plain) PLAIN=1; shift ;;
    --set) SETS+=("$2"); shift 2 ;;
    --colour) COLOUR=$2; shift 2 ;;
    --cloth) CLOTH=$2; shift 2 ;;
    --design) DESIGN=$2; shift 2 ;;
    --panels) PANELS=$2; shift 2 ;;
    *) echo "sew: unknown word $1" >&2; exit 2 ;;
  esac
done
d=$OUT/$n
if [ -n "$DESIGN" ]; then
  [ -f "$DESIGN" ] || { echo "sew: FAILED no design at $DESIGN" >&2; exit 1; }
  held=$(mktemp); cp "$DESIGN" "$held"; trap 'rm -f "$held"' EXIT
fi
rm -rf "${d:?}"; mkdir -p "$d"; printf '%s\n' "$words" > "$d/words.txt"
if [ -n "$DESIGN" ]; then
  cp "$held" "$d/design.yaml"
elif [ "$PLAIN" = 1 ]; then
  cp "$GC/assets/design_params/t-shirt.yaml" "$d/design.yaml"
else
  "$PY" -I "$T/garment_model.py" make "${GARMENT_MODEL:?the words model (garment_model.py train), or --plain}" "$words" "$d" > "$d/make.log"
fi
if [ ${#SETS[@]} -gt 0 ]; then "$PY" -I "$T/design.py" "$d/design.yaml" "$d/design.yaml" "${SETS[@]}" > /dev/null; fi
pattern() { (cd "$T" && DESIGN="$d/design.yaml" GID=$n "$PY" -I sample_designs.py "$GC" "$MEAS" "$OUT" 1 1) 2>&1 | grep -E "^sample: " | cut -c1-200 || true; }
said=$(pattern)
# refused as decoded from words alone (a combination GarmentCode's checks don't allow): the training design nearest the words
if [ ! -f "$d/$n.panels.json" ] && [ "$PLAIN" = 0 ] && [ -z "$DESIGN" ] && [ ${#SETS[@]} -eq 0 ] && [ -f "$d/nearest.yaml" ]; then
  cp "$d/nearest.yaml" "$d/design.yaml"; echo nearest > "$d/fallback.txt"; said=$(pattern)
  echo "sew: the design decoded from the words was refused; the nearest design known is used instead"
fi
[ -f "$d/$n.panels.json" ] || { echo "sew: FAILED the pattern can't be cut: ${said#sample: }" >&2; exit 1; }
log=$( (cd "$T" && "$PY" -I drape_mlx.py "$SDF" "$d/$n.panels.json" "$d" 150 -0.064 "$MEAS") 2>&1 ) || { echo "sew: FAILED the drape: $(grep -vE '^\s*$' <<<"$log" | tail -1)" >&2; exit 1; }
"$PY" -I -c 'import json,sys; r=json.load(open(sys.argv[1])); g=r["seam_gap_mm"]; print("sew: draped in %.0f s: %s" % (r["seconds"], "it stayed on and every seam closed" if r["ok"] else "FAULT " + ("it slid off" if not r["stayed"] else "a seam is open or cloth is in the skin") + " (seam gap %.0f mm at most)" % g.get("max", 0)))' "$d/$n.drape.json"
# baked in numpy (bake_np.py: no Blender, the same glb to 0.0 mm as bake_batch.py's); bake_batch.py stays for the
# data engine's pictures (PICTURES=1)
COLOUR=$COLOUR PANELS=$PANELS "$PY" -I "$T/bake_np.py" "$BODY" "$d" 2>&1 | grep -E '^bake|Error|Traceback' | sed 's/^bake: /sew: baked /'
[ -f "$d/$n.glb" ] || { echo "sew: FAILED no glb was baked" >&2; exit 1; }
if [ -n "$CLOTH" ]; then "$PY" -I "$T/fabric.py" "$d/$n.glb" "$CLOTH" | sed 's/^cloth: .*covered/sew: covered/'; fi
# its pictures, by raea's own renderer (views.tsx.in): NAME_front, _threequarter, _side, _back.png
v="$d/views"; rm -rf "${v:?}"; mkdir -p "$v/media" "$v/frames" && cp "$d/$n.glb" "$v/media/" \
  && frame=$("$PY" -I -c 'import json,struct,sys,math; b=open(sys.argv[1],"rb").read(); j=json.loads(b[20:20+struct.unpack("<I",b[12:16])[0]]); a=[j["accessors"][p["attributes"]["POSITION"]] for m in j["meshes"] for p in m["primitives"]]; lo=[min(x["min"][k] for x in a) for k in range(3)]; hi=[max(x["max"][k] for x in a) for k in range(3)]; c=[(l+h)/2 for l,h in zip(lo,hi)]; r=max(h-l for l,h in zip(lo,hi)); print("s/__CX__/%.4f/g;s/__CY__/%.4f/g;s/__CZ__/%.4f/g;s/__DIST__/%.4f/g" % (*c, 0.9*r/math.tan(0.31)))' "$d/$n.glb") \
  && sed "s/__GLB__/$n.glb/;$frame" "$T/views.tsx.in" > "$v/views.tsx"
if (cd "$v" && "${RAEA_BIN:-raea}" render views.tsx -o frames >/dev/null 2>&1); then
  k=0; for view in front threequarter side back; do f=$(printf '%s/frames/frame-%05d.png' "$v" "$k"); [ -f "$f" ] && mv "$f" "$d/${n}_$view.png"; k=$((k + 1)); done
  echo "sew: its pictures, drawn by raea: ${n}_front.png, _threequarter, _side, _back"
else
  echo "sew: its pictures could not be drawn (raea render views.tsx in $v failed); the garment itself is made"
fi
rm -rf "${v:?}"
echo "sew: made: $(cat "$d/caption.txt" 2>/dev/null || echo "$n")"
