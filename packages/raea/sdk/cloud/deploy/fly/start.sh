#!/bin/bash
# A Fly box's start, as root: the volume made the box's home, the box's own settings read from it, then the image's
# entrypoint (image/entrypoint.sh), which goes on as raea and runs the server. The server exits 0 when the box has been
# idle RAEA_CLOUD_IDLE_STOP_MIN minutes (server/idle.ts), and with the Machine's restart policy on-failure it then stays
# stopped until Fly's proxy starts it for the next request.
set -uo pipefail
H=/home/raea
# the box's name: RAEA_BOX, else the app's (raea-box-2 is the box raea-2)
BOX=${RAEA_BOX:-${FLY_APP_NAME:-box}}
BOX=${BOX/raea-box-/raea-}
mkdir -p "$H/work"
[ "$(stat -c %u "$H")" = 1000 ] || chown -R raea:raea "$H"
[ "$(stat -c %u "$H/work")" = 1000 ] || chown raea:raea "$H/work"
# footage is read 16 MB ahead (setup.sh's 12-01 measure on a Sprite; a volume gains the same on long reads)
for b in /sys/block/*/queue/read_ahead_kb; do echo 16384 > "$b" 2> /dev/null || true; done
# the box's own token, the farm's address and key, the agent key and raea cloud's address: kept on the volume, as a
# Sprite kept them (box.sh writes it; a box moved from a Sprite brings its own). Fly secrets, when set, come first.
if [ -s "$H/.raea-cloud.env" ]; then
  while IFS='=' read -r k v; do
    [[ "$k" =~ ^[A-Z_][A-Z0-9_]*$ ]] || continue
    [ -n "${!k:-}" ] || export "$k=$v"
  done < "$H/.raea-cloud.env"
fi
: "${RAEA_CLOUD_TOKEN:?the box has no RAEA_CLOUD_TOKEN: a Fly secret, or a line of ~/.raea-cloud.env}"
# what the box runs with, written back to its disk: raea cloud's fleet makes a new box from a healthy one by reading it
(umask 077; for k in RAEA_CLOUD_TOKEN RAEA_AGENT_KEY RAEA_API RAEA_CLOUD_GPU_URL RAEA_CLOUD_GPU_TOKEN; do
  [ -n "${!k:-}" ] && echo "$k=${!k}"
done > "$H/.raea-cloud.env.new" && mv "$H/.raea-cloud.env.new" "$H/.raea-cloud.env" && chown 1000:1000 "$H/.raea-cloud.env")
# the work folder by the path raea cloud names it on every box (/home/sprite is /home/raea: the image links it), so
# the folders and paths of projects made on a Sprite are the same here
export RAEA_CLOUD_WORK=/home/sprite/work
# the box's commits say which box made them
[ -s "$H/.gitconfig" ] || {
  sudo -u raea HOME=$H git config --global user.name "raea cloud $BOX"
  sudo -u raea HOME=$H git config --global user.email "$BOX@box.raea.io"
  sudo -u raea HOME=$H git config --global init.defaultBranch main
}
python3 - "$BOX" << 'PY'
import json, sys
p = "/opt/raea-cloud/BUILD.json"
b = json.load(open(p)); b["box"] = sys.argv[1]; json.dump(b, open(p, "w"))
PY
exec /opt/raea-cloud/image/entrypoint.sh
