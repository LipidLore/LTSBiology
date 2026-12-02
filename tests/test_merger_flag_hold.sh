#!/usr/bin/env bash
# merger_loop.sh verdict(): a proof that verdict_one.sh held for a flagged statement (content/open_review.json
# "flagged" on main, no proof on main yet) is held again at the same head from the id it saved, without running
# verdict_one.sh (no API call), and goes back to verdict_one.sh once the flag is resolved. Not marked done either way
# while held, like tools/merger_hold.txt.
set -eu -o pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
source "$root/tools/flagged_hold.sh"
eval "$(sed -n '/^verdict() {/,/^}/p' "$root/tools/merger_loop.sh")"
ROOT="$tmp"; B="$ROOT/base_1"
mkdir -p "$ROOT/done" "$B/tools" "$ROOT/base/content"
git -C "$ROOT/base" init -q -b main
review() { printf '{"flagged": {%s}}\n' "$1" > "$ROOT/base/content/open_review.json"
  git -C "$ROOT/base" add -A; git -C "$ROOT/base" -c user.email=t@e -c user.name=t commit -qm review; }
review '"mo-1": {"reason": "vacuous"}'
# the slot's verdict_one.sh: counts its runs and holds like the real one does for a flagged id
cat > "$B/tools/verdict_one.sh" <<'SH'
echo run >> "$MARK"
if [ -n "${HOLD_ID:-}" ]; then touch order_hold.flag; echo "held: statement $HOLD_ID is flagged (content/open_review.json on main)"; fi
SH
export MARK="$ROOT/runs"; : > "$MARK"
sha=$(printf '%040x' 7)
case_run() {  # $1 batch row id
  mkdir -p "$ROOT/batch/$1"; echo 7 > "$ROOT/batch/$1/pr.txt"; echo '{"verdict":"accepted"}' > "$ROOT/batch/$1/verdict.json"
  touch "$ROOT/done/$1.3"
  verdict "$1" "$sha" 3 "https://example.invalid/run" 0 1 success "batch #7" batch > /dev/null
}
# first time: verdict_one.sh holds it; the id is saved for this head and the run is not marked done
HOLD_ID=mo-1 case_run r1
[[ $(wc -l < "$MARK") == 1 && $(cat "$ROOT/flaghold/7.$sha") == mo-1 ]]
[[ ! -e "$ROOT/done/r1.3" && ! -e "$ROOT/done/pr.7.$sha" ]]
grep -q '#7 run r1.3: held: statement mo-1 is flagged, no verdict yet' "$ROOT/vlog.txt"
# next scan: held from the saved id, verdict_one.sh not run
case_run r2
[[ $(wc -l < "$MARK") == 1 && ! -e "$ROOT/done/r2.3" ]]
grep -q '#7 run r2.3: held: statement mo-1 is flagged (content/open_review.json on main), no verdict yet' "$ROOT/vlog.txt"
# a proof of mo-1 on main ends the hold: verdict_one.sh decides it (here: "already on main"), the head is marked done
mkdir -p "$ROOT/base/proofs"; echo proof > "$ROOT/base/proofs/mo-1.lean"
git -C "$ROOT/base" add -A; git -C "$ROOT/base" -c user.email=t@e -c user.name=t commit -qm proof
case_run r3
[[ $(wc -l < "$MARK") == 2 && ! -e "$ROOT/flaghold/7.$sha" && -e "$ROOT/done/pr.7.$sha" ]]
# a resolved flag (the id left "flagged") ends a saved hold too
git -C "$ROOT/base" rm -q proofs/mo-1.lean; git -C "$ROOT/base" -c user.email=t@e -c user.name=t commit -qm undo
rm -f "$ROOT/done/pr.7.$sha"; echo mo-1 > "$ROOT/flaghold/7.$sha"
review '"mo-2": {}'
case_run r4
[[ $(wc -l < "$MARK") == 3 && ! -e "$ROOT/flaghold/7.$sha" && -e "$ROOT/done/pr.7.$sha" ]]
# a saved id that is not a plain id is cleaned to one, never used as a path or pattern
rm -f "$ROOT/done/pr.7.$sha"; printf '../mo-2;rm\n' > "$ROOT/flaghold/7.$sha"
case_run r5
[[ $(wc -l < "$MARK") == 4 ]]
echo 'Verified flagged-statement holds in the merger loop: saved, reused without verdict_one.sh, and released.'
