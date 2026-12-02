#!/usr/bin/env bash
# tools/merger_workers.sh: warm slot copies may overlap two at a time ("pair") or three ("triple"), never more, and
# fresh copies stay serial; merger-slot-refresh keeps a slot's copy of main up to its age (900-3600 s) before the
# next review, while a tools/ change still refreshes it. Missing, malformed or expired controls keep 2 and 900 s.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
ROOT=$(mktemp -d); export ROOT
trap 'touch "$ROOT"/go-{1..9}; wait; rm -rf "$ROOT"' EXIT
mkdir -p "$ROOT/base/.github"
source "$repo/tools/merger_workers.sh"
declare -A SYNCED=() SYNCED_AT=() SYNC_RETRY=() SYNC_PIDS=() SYNC_REVS=()
COLD_SYNC=""; SZ=100; SLOTS=8; NEW_CHECKOUT=0; TOOLS_REV=first
NOW=$(date +%s)
df() { printf 'heading\nvolume 1 2 %s 4 /\n' 90000; }
sync_slot() { while [[ ! -e "$ROOT/go-$1" ]]; do sleep .05; done; }
for slot in 1 2 3 4 5; do mkdir -p "$ROOT/base_$slot/.git"; touch "$ROOT/base_$slot/.git/HEAD"; done
warm="$ROOT/base/.github/merger-warm-checkouts"; refresh="$ROOT/base/.github/merger-slot-refresh"
start() {  # $1 slot: one dispatcher pass per call (the overlap check admits one new copy per second)
  NOW=$(( NOW + 1 )); unset REVIEW_DISK_AT; ready_review_slot "$1" || :
}
finish_all() { touch "$ROOT"/go-{1..5}; finish_slot_sync wait; rm -f "$ROOT"/go-*; }

# triple: three warm copies at once, a fourth waits
echo "triple $(( NOW + 1000 ))" > "$warm"
for slot in 1 2 3 4; do start "$slot"; done
[[ ${#SYNC_PIDS[@]} == 3 && -z ${SYNC_PIDS[4]:-} ]]
finish_all; [[ ${SYNCED[1]} == first && ${SYNCED[3]} == first ]]
# pair: two at a time, as before
SYNCED=(); SYNCED_AT=(); echo "pair $(( NOW + 1000 ))" > "$warm"
for slot in 1 2 3; do start "$slot"; done
[[ ${#SYNC_PIDS[@]} == 2 && -z ${SYNC_PIDS[3]:-} ]]; finish_all
# expired or malformed: serial
for bad in "triple $(( NOW - 1 ))" "quad $(( NOW + 1000 ))" "triple $(( NOW + 1000 )) extra"; do
  SYNCED=(); SYNCED_AT=(); echo "$bad" > "$warm"
  for slot in 1 2; do start "$slot"; done
  [[ ${#SYNC_PIDS[@]} == 1 ]]; finish_all
done
# a fresh checkout (no .git/HEAD) is never copied beside another one
SYNCED=(); SYNCED_AT=(); echo "triple $(( NOW + 1000 ))" > "$warm"; rm -rf "$ROOT/base_5"
start 5; start 1; [[ ${#SYNC_PIDS[@]} == 1 && $COLD_SYNC == 5 ]]; finish_all; [[ -z $COLD_SYNC ]]

# refresh age: a copy synced 20 minutes ago is reused under "use 1800", refreshed without the control
SYNCED=(); SYNCED_AT=(); for slot in 1 2; do SYNCED[$slot]=first; SYNCED_AT[$slot]=$(( NOW - 1200 )); done
echo "use 1800 $(( NOW + 1000 ))" > "$refresh"
NOW=$(( NOW + 1 )); unset REVIEW_DISK_AT; ready_review_slot 1; [[ $SLOT_REFRESH_AGE == 1800 ]]
SYNCED_AT[1]=$(( NOW - 1900 )); NOW=$(( NOW + 1 )); ! ready_review_slot 1; finish_all
# a tools/ change refreshes it anyway
TOOLS_REV=second; NOW=$(( NOW + 1 )); ! ready_review_slot 2; [[ -n ${SYNC_PIDS[2]:-} ]]; finish_all
[[ ${SYNCED[2]} == second ]]
# out of range, expired or malformed: 900 s
for bad in "use 600 $(( NOW + 1000 ))" "use 7200 $(( NOW + 1000 ))" "use 1800 $(( NOW - 1 ))" "use 1800" "keep 1800 $(( NOW + 1000 ))"; do
  echo "$bad" > "$refresh"; NOW=$(( NOW + 1 )); slot_refresh_age; [[ $SLOT_REFRESH_AGE == 900 ]]
done
rm "$refresh"; slot_refresh_age; [[ $SLOT_REFRESH_AGE == 900 ]]
echo "slot copies: triple overlap, serial fresh copies and refresh age passed."
