#!/usr/bin/env bash
# The dispatcher drops a queue row whose id cannot name a turn or a done/ marker (30 Nov: a GitHub 404 body glued to
# a batch row id paused every admission for 30 s, again and again, once it reached the head of the queue) and admits
# the next row in the same pass. Runs the real dispatch block of tools/merger_loop.sh.
set -uo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
ROOT=$(mktemp -d); export ROOT
trap 'touch "$ROOT/finish"; wait; rm -rf "$ROOT"' EXIT
mkdir -p "$ROOT/base/.github" "$ROOT/done" "$ROOT/review-rows" "$ROOT/order"
cd "$ROOT" || exit 1
touch queue.tsv verdicts.log
source "$repo/tools/merger_workers.sh"
source "$repo/tools/merger_handoff.sh"
source "$repo/tools/merger_order.sh"
source "$repo/tools/merger_pick.sh"
sed -n '/^  # every free slot takes/,/^  sleep 1/{ /^  sleep 1/!p; }' "$repo/tools/merger_loop.sh" > admit.sh
grep -q 'dropped a malformed row' admit.sh || { echo "dispatcher has no malformed-row guard"; exit 1; }
NOW=$(date +%s); expiry=$(( NOW + 3600 ))
SLOTS=2; MAXS=2; SZ=100; HIGH_SLOT=0; QI=0; LAST_QSAVE=$NOW; START=0
ORDER_DIR="$ROOT/order"; ORDER_ROWS="$ROOT/review-rows"; ORDER_SEQ=0; ORDER_ADMIT_AFTER=0; LAST_ORDER_RETRY=$NOW
declare -A SPID=() SLOT_TICKET=() SLOT_HEADS=() SLOT_ROW=() SLOT_FAST=()
declare -A SYNCED=() SYNCED_AT=() SYNC_RETRY=() SYNC_PIDS=() SYNC_REVS=()
TOOLS_REV=one; COLD_SYNC=""
for slot in 1 2; do mkdir -p "$ROOT/base_$slot"; SYNCED[$slot]=$TOOLS_REV; SYNCED_AT[$slot]=$NOW; done
echo "use $expiry" > "$ROOT/base/.github/merger-review-order"
df() { printf 'heading\nvolume 1 2 90000 4 /\n'; }
verdict() { while [[ ! -e "$ROOT/finish" ]]; do sleep .05; done; }
bad='{"message":"Not Found","documentation_url":"https://docs.github.com/rest","status":"404"}b7-0000000000000000000000000000000000000007'
QL=()
printf -v row '%s\t%040d\t3\thttps://github.com/o/r/actions/runs/9#pr-7-000000000000\t2026-01-01T00:00:00Z\tsuccess\tbatch #7\tbatch' "$bad" 7
QL+=("$row")
for n in 8 9; do
  printf -v row '%s\t%040d\t1\turl\t2026-01-01T00:00:00Z\tsuccess\tcheck-proof #%s\t' "$n" "$n" "$n"; QL+=("$row")
done
NOW=$(( NOW + 1 )); source ./admit.sh
grep -q 'queue: dropped a malformed row: {"message":"Not Found"' merger_out.txt || { echo "row not dropped"; exit 1; }
! grep -q 'review admission deferred' merger_out.txt 2>/dev/null || { echo "admissions were deferred"; exit 1; }
[[ $ORDER_ADMIT_AFTER == 0 && $QI == 3 && $BUSY == 2 && -e done/8.1 && -e done/9.1 ]] || { echo "next rows not admitted: QI=$QI BUSY=$BUSY"; exit 1; }
# the saved queue no longer holds it
printf '%s\n' "${QL[@]:$QI}" | grep -q 'Not Found' && { echo "row still queued"; exit 1; }
echo "dispatcher: malformed queue row dropped, next rows admitted passed."
