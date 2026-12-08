#!/bin/bash
# The component library's catalog, given what an agent picks a component by (tools/library-meta/enrich.ts): each item
# matched by content to the upstream component it came from, with what it draws, when to use it and when not, the
# phrases people ask for it with, its props, and the length and size it was designed at. `raea make component list
# WORDS` searches these and `raea make component show NAME` prints them.
#   tools/library-meta.sh [UPSTREAM]   UPSTREAM holds a checkout of each source catalog.json names, in a folder named as
#                                      the catalog names it (remocn, snapcn, rve-templates); with none given they're
#                                      cloned (shallow) from the catalog's urls into a scratch folder, removed after
#   REPORT=1 tools/library-meta.sh      also lists the upstream components the library didn't take
# Run it after adding to the library or after upstream's docs change, then read the diff: hand.json beside enrich.ts
# holds the words written by hand (snapcn's and React Video Editor's components have no when-to-use docs upstream).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cat=$ROOT/sdk/raea/library/components/catalog.json
up=${1:-}
if [ -z "$up" ]; then
  up=$(mktemp -d "${TMPDIR:-/tmp}/library-meta.XXXXXX")
  trap 'rm -rf "$up"' EXIT
  jq -r '.sources | to_entries[] | "\(.key) \(.value.url)"' "$cat" | while read -r key url; do
    GIT_LFS_SKIP_SMUDGE=1 git clone -q --depth 1 "$url.git" "$up/$key"
  done
fi
for d in $(jq -r '.sources | keys[]' "$cat"); do [ -d "$up/$d" ] || { echo "library-meta: no $up/$d" >&2; exit 2; }; done
bun "$ROOT/tools/library-meta/enrich.ts" "$up" ${REPORT:+--report}
