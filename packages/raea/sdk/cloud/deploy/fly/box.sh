#!/bin/bash
# raea cloud's agent boxes as Fly Machines (12-03; they were Sprites, deploy/sprites/, which ran at most 10 at once and
# read their disk in about 26 ms a read). Each box is a Fly app of its own (raea-box-2 is the box raea-2) with one
# Machine of the box image (Dockerfile here) and one volume for its home folder: the agents' sign-ins, the box's
# settings (~/.raea-cloud.env) and ~/work. The Machine stops itself when the box is idle (server/idle.ts) and Fly's
# proxy starts it at the next request, so it bills while it works. From sdk/cloud:
#
#   deploy/fly/box.sh image [VERSION]   the box image built and pushed: raea VERSION's Linux release (the newest when
#                                       none is named) and sdk/cloud's server from this tree (RAEA_CLOUD_REF: from
#                                       raea's repo at that commit). Prints the image, kept in ~/.config/raea-cloud/fly-image
#   deploy/fly/box.sh up NAME           the box made or brought onto the last image built: its app, addresses, volume,
#                                       settings and Machine, then its health
#   deploy/fly/box.sh move NAME         a Sprite box onto Fly: its settings (its token too, so raea cloud's list only
#                                       changes address) and its home folder copied, then listed in raea cloud
#   deploy/fly/box.sh register NAME     the box into raea cloud's list at its Fly address (POST /v1/admin/boxes)
#   deploy/fly/box.sh status NAME       its address, Machine and health
#   deploy/fly/box.sh token NAME        its RAEA_CLOUD_TOKEN
#   deploy/fly/box.sh list              raea cloud's boxes in order, each one's health and build
#   deploy/fly/box.sh latest [VERSION]  the image built for a release and every Fly box in raea cloud's list put on it
#   deploy/fly/box.sh key NAME          a raea agent key (raea_ak_...) from stdin, or the clipboard, onto the box
#   deploy/fly/box.sh sh NAME [CMD]     a shell on the box (as root), or CMD there
#
# The org is raea's, written once in ~/.config/raea-cloud/fly.env (RAEA_FLY_ORG=raea), never another business's. Each
# box's settings are kept on this Mac too, in ~/.config/raea-cloud/boxes/NAME.env (mode 600), and go to the box as Fly
# secrets; the farm's come from ~/.config/raea-cloud/farm.env.
set -euo pipefail
REPO=shinyobjectz/raea
HERE=$(cd "$(dirname "$0")/../.." && pwd)
CONF=$HOME/.config/raea-cloud
FLY_CONF=${RAEA_FLY_ENV:-$CONF/fly.env}
ORG=$([ -f "$FLY_CONF" ] && sed -n 's/^RAEA_FLY_ORG=//p' "$FLY_CONF" | tail -1 || true)
[ -n "$ORG" ] || { echo "fly box: write RAEA_FLY_ORG=<the Fly org raea owns> in $FLY_CONF (fly orgs list)"; exit 2; }
# Content Jet's org and any other business's: never (private/cloud/sprites-denied.txt lists them for Sprites too)
DENIED=$(git -C "$HERE" rev-parse --show-toplevel 2> /dev/null)/private/cloud/sprites-denied.txt
if { [ -f "$DENIED" ] && grep -qxF "$ORG" "$DENIED"; } || [ "$ORG" = kamal-hafid ]; then
  echo "fly box: $ORG belongs to another business; raea's boxes go in an org raea owns"; exit 2
fi
REGION=${RAEA_FLY_REGION:-iad}
SIZE=${RAEA_BOX_SIZE:-performance-8x}
VOLUME_GB=${RAEA_BOX_DISK_GB:-100}
IMAGE_APP=raea-box-image
FARM=${RAEA_FARM_ENV:-$CONF/farm.env}
newest() { gh release view -R "$REPO" --json tagName -q .tagName 2> /dev/null | sed 's/^v//'; }
NAME=${2:-}
app() { echo "raea-box-${1#raea-}"; }
url() { echo "https://$(app "$1").fly.dev"; }
envfile() { echo "$CONF/boxes/$1.env"; }
need_name() { [ -n "$NAME" ] || { echo "fly box: name the box (raea-2)"; exit 2; }; }
# whether the org has an app by this name (fly apps list --json: its table draws borders round each name)
has_app() { fly apps list --org "$ORG" --json 2> /dev/null | python3 -c 'import json,sys; sys.exit(0 if any(a.get("Name") == sys.argv[1] for a in json.load(sys.stdin)) else 1)' "$1"; }
machine() { fly machines list -a "$(app "$1")" --json 2> /dev/null | python3 -c 'import json,sys
m=[x for x in json.load(sys.stdin) if x.get("state")!="destroyed"]
print(m[0]["id"] if m else "")'; }
healthy() {
  local u t
  u=$(url "$1") t=$(sed -n 's/^RAEA_CLOUD_TOKEN=//p' "$(envfile "$1")")
  for _ in $(seq 1 60); do
    curl -fsS -m 20 -H "authorization: Bearer $t" "$u/v1/health" 2> /dev/null && return 0
    sleep 5
  done
  return 1
}

case "${1:-}" in
image)
  version=${2:-${RAEA_VERSION:-$(newest)}}
  [ -n "$version" ] || { echo "fly box: couldn't read raea's newest release (gh signed in?)"; exit 2; }
  src=$HERE
  if [ -n "${RAEA_CLOUD_REF:-}" ]; then
    # sdk/cloud at that commit of raea's repo, as a release's boxes take it
    src=$(mktemp -d)
    git -C "$src" init -q && git -C "$src" sparse-checkout set sdk/cloud
    git -C "$src" fetch -q --depth 1 --filter=blob:none "https://github.com/$REPO" "$RAEA_CLOUD_REF" && git -C "$src" checkout -q FETCH_HEAD
    src=$src/sdk/cloud
    commit=$RAEA_CLOUD_REF dirty=false
  else
    commit=$(git -C "$HERE" rev-parse HEAD)
    dirty=$([ -n "$(git -C "$HERE" status --porcelain -- .)" ] && echo true || echo false)
  fi
  has_app "$IMAGE_APP" || fly apps create "$IMAGE_APP" --org "$ORG" > /dev/null
  # (|| true: on a clean tree the test fails, and set -e ended the script there with nothing said)
  label=v$version-${commit:0:10}$([ "$dirty" = true ] && echo "-dirty-$(date +%s)" || true)
  (cd "$src" && fly deploy --build-only --push -a "$IMAGE_APP" -c deploy/fly/image.toml --dockerfile deploy/fly/Dockerfile \
    --image-label "$label" --build-arg RAEA_VERSION="$version" --build-arg COMMIT="$commit" --build-arg DIRTY="$dirty" .) >&2
  echo "registry.fly.io/$IMAGE_APP:$label" | tee "$CONF/fly-image"
  ;;
up)
  need_name
  image=${RAEA_BOX_IMAGE:-$(cat "$CONF/fly-image" 2> /dev/null || true)}
  [ -n "$image" ] || { echo "fly box: no image built yet (deploy/fly/box.sh image)"; exit 2; }
  a=$(app "$NAME") f=$(envfile "$NAME")
  mkdir -p "$CONF/boxes" && chmod 700 "$CONF/boxes"
  if [ ! -s "$f" ]; then
    # a new box: its own token, and the farm's settings
    [ -f "$FARM" ] || { echo "fly box: $FARM names no farm (RAEA_CLOUD_GPU_URL, RAEA_CLOUD_GPU_TOKEN)"; exit 2; }
    (umask 077; { echo "RAEA_CLOUD_TOKEN=$(openssl rand -hex 32)"; grep '^RAEA_CLOUD_GPU_' "$FARM"; echo "RAEA_API=https://api.raea.cloud"; } > "$f")
    echo "fly box: $NAME is new: settings in $f (its agent key: deploy/fly/box.sh key $NAME)"
  fi
  has_app "$a" || fly apps create "$a" --org "$ORG" > /dev/null
  fly ips list -a "$a" 2> /dev/null | grep -q 'v6' || {
    fly ips allocate-v4 --shared -a "$a" > /dev/null
    fly ips allocate-v6 -a "$a" > /dev/null
  }
  # the box's settings as Fly secrets, from the file (never on a command line)
  fly secrets import --stage -a "$a" < "$f" > /dev/null
  fly volumes list -a "$a" --json 2> /dev/null | python3 -c 'import json,sys; sys.exit(0 if any(v.get("name") == "home" and v.get("state") != "destroyed" for v in json.load(sys.stdin)) else 1)' || fly volumes create home --size "$VOLUME_GB" --region "$REGION" -a "$a" -y > /dev/null
  id=$(machine "$NAME")
  if [ -z "$id" ]; then
    fly machine run "$image" -a "$a" -r "$REGION" --vm-size "$SIZE" -v home:/home/raea -n box \
      -p 443:8080/tcp:tls:http -p 80:8080/tcp:http --autostart --autostop=off --restart on-failure --detach > /dev/null
    # a Machine made by run takes the app's secrets as it's made; from then on the box reads its settings from
    # ~/.raea-cloud.env on its volume (start.sh)
    fly secrets deploy -a "$a" > /dev/null 2>&1 || true
  elif [ "$(fly machines list -a "$a" --json 2> /dev/null | python3 -c 'import json, sys; print(json.load(sys.stdin)[0]["config"]["image"].split("@")[0])')" != "${image%@*}" ]; then
    # a new image: the Machine made again from it (it restarts; its volume stays). Only then: a restart cut off a
    # home's upload that had started after the health check passed on the instance before it (12-03, raea-3, 5, 11)
    fly machine update "$id" -a "$a" --image "$image" --vm-size "$SIZE" --autostart --autostop=off --restart on-failure -y > /dev/null
    fly machine wait "$id" -a "$a" --state started --wait-timeout 120 > /dev/null 2>&1 || true
  fi
  healthy "$NAME" > /dev/null || { echo "fly box: $NAME didn't answer at $(url "$NAME")"; exit 1; }
  "$0" status "$NAME"
  ;;
move)
  need_name
  # the Sprite's settings, its token among them, so raea cloud only changes the box's address
  . "$(dirname "$0")/../sprites/org.sh"
  f=$(envfile "$NAME")
  mkdir -p "$CONF/boxes" && chmod 700 "$CONF/boxes"
  (umask 077; sprite exec -o "$ORG" -s "$NAME" -- cat /home/sprite/.raea-cloud.env > "$f")
  grep -q '^RAEA_CLOUD_TOKEN=' "$f" || { echo "fly box: couldn't read $NAME's settings from its Sprite"; exit 1; }
  ORG=$(sed -n 's/^RAEA_FLY_ORG=//p' "$FLY_CONF" | tail -1) "$0" up "$NAME"
  # its home folder, but for caches anything can make again: agents' sign-ins, their sessions, ~/work. Sent by the
  # Sprite itself straight to the new box's file API (it streams to disk), never through this Mac (12-03: through
  # sprite exec it came at about 4 MB/s), then unpacked there
  a=$(app "$NAME")
  # a home that arrived whole in a try before this one is unpacked, not sent again (a .part is only part of one)
  healthy "$NAME" > /dev/null || true
  if fly ssh console -a "$a" -q -C "test -s /home/raea/work/.move/home.tar.zst" > /dev/null 2>&1; then
    echo "fly box: $NAME's home arrived in a try before this one: unpacking it"
  else
  fly ssh console -a "$a" -q -C "rm -rf /home/raea/work/.move" > /dev/null 2>&1 || true
  echo "fly box: sending $NAME's home from its Sprite to $(url "$NAME")"
  # --no-stdin: a dropped link to the Sprite reconnects to the same session (12-03: all four copies lost theirs at
  # once, 6 minutes in, and with stdin attached sprite exec refuses to reconnect)
  sprite exec --no-stdin -o "$ORG" -s "$NAME" -- bash -c ". ~/.raea-cloud.env && tar -C /home/sprite --exclude=./.cache --exclude=./.npm --exclude=./.raea-cloud.env --exclude=./work/.move -cf - . | zstd -q -T0 -3 | curl -fsS --retry 0 -T - -H \"authorization: Bearer \$RAEA_CLOUD_TOKEN\" '$(url "$NAME")/v1/files?path=.move/home.tar.zst' && echo SENT-WHOLE" > "$CONF/boxes/$NAME.move.log" 2>&1 &
  sending=$!
  # what has arrived, every 15 s; nothing more in MOVE_STILL_S (2 minutes) and the copy is stopped there, never waited
  # out (12-03, Shane: fail fast at every step)
  tok=$(sed -n 's/^RAEA_CLOUD_TOKEN=//p' "$f" | tail -1)
  got=-1 since=$SECONDS
  while kill -0 "$sending" 2> /dev/null; do
    n=$(curl -s -m 20 -H "authorization: Bearer $tok" "$(url "$NAME")/v1/files?path=.move" | python3 -c 'import json, sys
try: print(sum(d.get("bytes") or 0 for d in json.load(sys.stdin)))
except Exception: print(-1)')
    if [ "${n:--1}" -gt "$got" ]; then
      echo "fly box: $NAME: $((n / 1048576)) MB arrived"
      got=$n since=$SECONDS
    elif [ $((SECONDS - since)) -ge "${MOVE_STILL_S:-120}" ]; then
      kill "$sending" 2> /dev/null
      echo "fly box: $NAME's upload stopped growing at $((got / 1048576)) MB for $((SECONDS - since)) s: stopped; run move again"
      exit 1
    fi
    sleep 15
  done
  wait "$sending"
  grep -v 'bind: warning' "$CONF/boxes/$NAME.move.log"
  grep -q SENT-WHOLE "$CONF/boxes/$NAME.move.log" || { echo "fly box: $NAME's home didn't arrive whole (above); nothing unpacked, run move again"; exit 1; }
  fi
  # unpacked there, saying so every 500 MB (a silent unpack of 26 GB looked stalled: 12-03, raea-4 and raea-6)
  # run from inside the work folder, which the box's idle stop sees as work going on (server/idle.ts); the box woken
  # first, as fly ssh doesn't start a stopped Machine
  healthy "$NAME" > /dev/null || true
  # and the box held while it unpacks (~/.raea-hold, which its idle stop reads): its image may be older than idle.ts's
  # real-path match
  fly ssh console -a "$a" -q -C "sh -c '(while kill -0 \$\$ 2> /dev/null; do touch /home/raea/.raea-hold; sleep 60; done) & cd /home/raea/work/.move && zstd -dqc home.tar.zst | tar -C /home/raea -xf - --checkpoint=50000 --checkpoint-action=echo=\"fly box: $NAME: %{}T unpacked\" && cd /home/raea && rm -rf work/.move && chown -R raea:raea /home/raea && du -sh /home/raea'"
  # its own settings on its disk too, as a Sprite kept them
  fly ssh console -a "$a" -q -C "sh -c 'umask 077; cat > /home/raea/.raea-cloud.env && chown raea:raea /home/raea/.raea-cloud.env'" < "$f"
  # RAEA_BOX_REGISTER=0: copied, but raea cloud still sends work to the Sprite until deploy/fly/box.sh register NAME
  if [ "${RAEA_BOX_REGISTER:-1}" = 0 ]; then echo "fly box: $NAME copied; not registered yet"; else "$0" register "$NAME"; fi
  ;;
register)
  need_name
  api=${RAEA_CLOUD_API:-https://api.raea.cloud}
  key=${RAEA_CLOUD_ADMIN_KEY:-$(security find-generic-password -s raea-cloud-prod-staff-key -w 2> /dev/null || true)}
  [ -n "$key" ] || { echo "fly box: no staff key (RAEA_CLOUD_ADMIN_KEY, or raea-cloud-prod-staff-key in the keychain)"; exit 2; }
  tok=$(sed -n 's/^RAEA_CLOUD_TOKEN=//p' "$(envfile "$NAME")")
  body=$(python3 -c 'import json,sys; print(json.dumps({"name": sys.argv[1], "url": sys.argv[2], "token": sys.argv[3], "first": sys.argv[4] == "1"}))' "$NAME" "$(url "$NAME")" "$tok" "${RAEA_BOX_FIRST:-0}")
  curl -fsS -X POST -H "authorization: Bearer $key" -H 'content-type: application/json' --data-binary @- "$api/v1/admin/boxes" <<< "$body" > /dev/null || { echo "fly box: raea cloud refused $NAME"; exit 1; }
  echo "fly box: $NAME is listed in raea cloud at $(url "$NAME")"
  ;;
status)
  need_name
  echo "$(url "$NAME")  machine $(machine "$NAME")"
  t=$(sed -n 's/^RAEA_CLOUD_TOKEN=//p' "$(envfile "$NAME")")
  curl -fsS -m 60 -H "authorization: Bearer $t" "$(url "$NAME")/v1/health" | head -c 600
  echo
  ;;
token) need_name; sed -n 's/^RAEA_CLOUD_TOKEN=//p' "$(envfile "$NAME")" ;;
list) exec "$(dirname "$0")/../sprites/box.sh" list ;;
latest)
  version=${2:-$(newest)}
  [ -n "$version" ] || { echo "fly box: couldn't read raea's newest release (gh signed in?)"; exit 2; }
  linux=raea-$version-linux-x86_64.tar.gz
  gh release view "v$version" -R "$REPO" --json assets -q '.assets[].name' 2> /dev/null | grep -qx "$linux" || { echo "fly box: v$version has no $linux yet: no box changed"; exit 1; }
  ref=$(gh api "repos/$REPO/commits/v$version" -q .sha) || { echo "fly box: couldn't read v$version's commit"; exit 1; }
  RAEA_CLOUD_REF=$ref "$0" image "$version" > /dev/null
  names=$("$0" list | sed 's/^[* ] *//' | awk '{print $1}' | grep '^raea-' || true)
  failed=""
  for b in $names; do
    [ -s "$(envfile "$b")" ] || { echo "fly box: $b isn't a Fly box here (no $(envfile "$b")): passed over"; continue; }
    echo "fly box: $b onto raea $version (${ref:0:10})"
    "$0" up "$b" > /dev/null || failed+=" $b"
  done
  [ -z "$failed" ] || { echo "fly box: not on $version:$failed"; exit 1; }
  echo "fly box: every Fly box is on raea $version"
  ;;
key)
  need_name
  if [ -t 0 ]; then k=$(pbpaste); else k=$(cat); fi
  k=$(printf %s "$k" | tr -d '[:space:]')
  case "$k" in raea_ak_*) ;; *) echo "fly box: that isn't a raea agent key (raea_ak_...)"; exit 2 ;; esac
  f=$(envfile "$NAME")
  (umask 077; { grep -v '^RAEA_AGENT_KEY=' "$f" || true; echo "RAEA_AGENT_KEY=$k"; } > "$f.new" && mv "$f.new" "$f")
  printf 'RAEA_AGENT_KEY=%s\n' "$k" | fly secrets import -a "$(app "$NAME")" > /dev/null && echo "fly box: agent key on $NAME, its Machine restarted"
  ;;
sh)
  need_name
  if [ -n "${3:-}" ]; then fly ssh console -a "$(app "$NAME")" -q -C "$3"; else fly ssh console -a "$(app "$NAME")"; fi
  ;;
*)
  sed -n '2,25p' "$0"
  exit 2
  ;;
esac
