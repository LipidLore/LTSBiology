#!/usr/bin/env bash
# tools/merger_loop.sh restart in place: the drain of the slots is bounded. A worker that ignores TERM (with a child in
# its own process group, as timeout makes, and a grandchild) and a checkout copy that ignores TERM are killed after
# the drain; a worker that finishes in time is not. The killed worker's saved row stays and no verdict marker is
# written, so a checkpoint saves it as queued and the new version's recovery sweep queues it again.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
ROOT=$(mktemp -d); export ROOT
cleanup() {
  local f; for f in "$ROOT"/*.pid "$ROOT"/work_*/*.pid; do [[ -s $f ]] && kill -KILL "$(cat "$f")" 2>/dev/null || :; done
  pkill -KILL -P "${WD:-0}" sleep 2>/dev/null || :; kill -KILL "${WD:-0}" 2>/dev/null || :; rm -rf "$ROOT"
}
trap cleanup EXIT
( sleep 120; echo "restart drain test: hung" >&2; kill -KILL $$ ) & WD=$!
mkdir -p "$ROOT/base/.github" "$ROOT/done" "$ROOT/spool"; touch "$ROOT/merger_out.txt" "$ROOT/vlog.txt"
sed -n '/^restart_log() {/,/^iso() {/{ /^iso() {/!p; }' "$repo/tools/merger_loop.sh" > "$ROOT/restart.sh"
grep -q '^restart_drain() {' "$ROOT/restart.sh"
source "$ROOT/restart.sh"
source "$repo/tools/merger_order.sh"
source "$repo/tools/merger_workers.sh"
declare -A SPID=() SLOT_ROW=() SLOT_TICKET=() SYNCED=() SYNCED_AT=() SYNC_RETRY=() SYNC_PIDS=() SYNC_REVS=()
COLD_SYNC=""; ORDER_DIR=""; ORDER_ROWS="$ROOT/review-rows"; ORDER_SEQ=0; OMA_ORDER_MODE=off
END=$(( $(date -u +%s) + 3600 ))
SHA1=$(printf '%040d' 1); SHA2=$(printf '%040d' 2)
gone() { local s; s=$(ps -o stat= -p "$1" 2>/dev/null) || return 0; [[ $s == Z* ]]; }

# the fake review: like verdict(), it marks the head given only when its check returns 0
verdict() {  # $1 run, $2 head, $3 attempt, $4 url, $5 old, $6 slot, $7 conclusion, $8 title, $9 mode
  local W="$ROOT/work_$6" PR=${8##*#} RC
  rm -rf "$W" && mkdir -p "$W"
  if [[ $PR == 4242 ]]; then
    # a child in the merger's process group that ignores TERM, and one under timeout (its own group) with a grandchild
    bash -c 'trap "" TERM; echo $$ > "$1/direct.pid"; while :; do sleep 0.2; done' _ "$W" &
    timeout 900 bash -c 'trap "" TERM; echo $$ > "$1/stubborn.pid"; sleep 600 & echo $! > "$1/grandchild.pid"
      while :; do sleep 0.2; done' _ "$W"
    RC=$?
  else
    sleep 1; RC=0
  fi
  [[ $RC == 0 ]] && touch "$ROOT/done/pr.$PR.$2"
  return 0
}
admit() {  # $1 slot, $2 run, $3 title, $4 head: as the dispatcher admits a row
  local row
  printf -v row '%s\t%s\t1\thttps://github.com/o/r/actions/runs/%s\t2026-11-30T19:00:00Z\tsuccess\t%s' "$2" "$4" "$2" "$3"
  reserve_merger_turn "$row" "$2.1"
  touch "$ROOT/done/$2.1"
  SLOT_ROW[$1]="$2.1"; SLOT_TICKET[$1]=$OMA_ORDER_TICKET
  ordered_verdict "$2" "$4" 1 "https://github.com/o/r/actions/runs/$2" 0 "$1" success "$3" "" & SPID[$1]=$!
  exec {ORDER_FD}>&-
}
sync_slot() { bash -c 'trap "" TERM; echo $$ > "$1/sync.pid"; while :; do sleep 0.2; done' _ "$ROOT"; }

admit 1 9001 "check-proof #4242" "$SHA1"
admit 2 9002 "check-proof #77" "$SHA2"
SYNC_REVS[3]=rev; sync_slot 3 & SYNC_PIDS[3]=$!
for f in work_1/direct.pid work_1/stubborn.pid work_1/grandchild.pid sync.pid; do
  for _ in $(seq 100); do [[ -s "$ROOT/$f" ]] && break; sleep 0.1; done; [[ -s "$ROOT/$f" ]]
done

export MERGER_RESTART_DRAIN=4 MERGER_RESTART_KILL_GRACE=1
t0=$SECONDS
restart_drain > "$ROOT/drain.out"
took=$(( SECONDS - t0 ))
cat "$ROOT/drain.out"
(( took >= 4 && took <= 15 )) || { echo "drain took ${took}s"; exit 1; }
grep -qx 'restart: draining 3 slots (2 reviews, 1 checkout copies), at most 4 s' "$ROOT/drain.out"
grep -q '^restart: killed slot 1 (#4242) run 9001.1' "$ROOT/drain.out"
grep -qx 'restart: killed slot 3 (checkout copy)' "$ROOT/drain.out"
! grep -q 'killed slot 2' "$ROOT/drain.out"
grep -q 'restart: killed slot 1 (#4242)' "$ROOT/merger_out.txt"
grep -q '#4242 run 9001.1: worker in slot 1 killed by the restart' "$ROOT/vlog.txt"
# every process of the stubborn worker and of the copy is gone; the slots are free
for f in work_1/direct.pid work_1/stubborn.pid work_1/grandchild.pid sync.pid; do
  gone "$(cat "$ROOT/$f")" || { echo "$f survived"; exit 1; }
done
[[ -z ${SPID[1]} && -z ${SPID[2]} && ${#SYNC_PIDS[@]} == 0 ]]
# the finished review is given and its row released; the killed one keeps its row and is not given
[[ -e "$ROOT/done/pr.77.$SHA2" && ! -e "$ORDER_ROWS/9002.1" ]]
[[ -s "$ORDER_ROWS/9001.1" && ! -e "$ROOT/done/pr.4242.$SHA1" ]]
# a checkpoint taken now saves the row as queued, without its provisional run marker
D="$ROOT/state_out"; mkdir -p "$D"; printf 'queued\trow\t1\tu\tt\tsuccess\tcheck-proof #5\n' > "$D/queue.tsv"
ls "$ROOT/done" > "$D/done.list"; grep -qx 9001.1 "$D/done.list"
python3 -I "$repo/tools/merger_turn.py" checkpoint "$ORDER_ROWS" "$D"
grep -qx "$(cat "$ORDER_ROWS/9001.1")" "$D/queue.tsv"; ! grep -qx 9001.1 "$D/done.list"
# the new version (no active slot) queues the row again and drops the run marker
python3 -I "$repo/tools/merger_turn.py" recover "$ROOT" $(( $(date +%s) + 300 ))
[[ ! -e "$ROOT/done/9001.1" ]]
grep -qx "$(cat "$ORDER_ROWS/9001.1")" "$ROOT"/spool/c.*

# workers that finish within the drain: nothing is killed, the drain ends with them
admit 1 9003 "check-proof #78" "$SHA1"
MERGER_RESTART_DRAIN=60 restart_drain > "$ROOT/drain2.out"
grep -qx 'restart: draining 1 slots (1 reviews, 0 checkout copies), at most 60 s' "$ROOT/drain2.out"
! grep -q 'killed' "$ROOT/drain2.out"
[[ -e "$ROOT/done/pr.78.$SHA1" && ! -e "$ORDER_ROWS/9003.1" && -z ${SPID[1]} ]]
# nothing running: nothing to wait for
unset MERGER_RESTART_DRAIN; restart_drain | grep -qx 'restart: draining 0 slots (0 reviews, 0 checkout copies), at most 1200 s'

source <(sed -n '/^request_durable_writer_stop() {/,/^LLID=/{ /^LLID=/!p; }' "$repo/tools/merger_loop.sh")
WRITER_CREDIT_PID=""
touch "$ROOT/writer-publisher-ready"
( while [[ ! -e "$ROOT/writer-stop" ]]; do sleep 0.1; done; touch "$ROOT/writer-finished" ) & WRITER_PID=$!
echo "$WRITER_PID" > "$ROOT/writer.pid"
MERGER_WRITER_STOP_WAIT=15 request_durable_writer_stop
wait_durable_writer > "$ROOT/writer-stop.out"
[[ -e "$ROOT/writer-finished" && ! -e "$ROOT/writer-publisher-ready" && ! -s "$ROOT/writer-stop.out" ]]
rm "$ROOT/writer-stop" "$ROOT/writer.pid"

# Both writer processes can have descendants in a timeout-created process group.
stubborn_writer() {
  local kind=$1
  trap 'touch "$ROOT/$kind.term"' TERM
  timeout 900 bash -c 'trap "" TERM; echo $$ > "$1/$2-transport.pid"
    sleep 600 & echo $! > "$1/$2-grandchild.pid"
    while :; do sleep 0.2; done' _ "$ROOT" "$kind" &
  while :; do sleep 0.2; done
}
stubborn_writer writer & WRITER_PID=$!
stubborn_writer credit & WRITER_CREDIT_PID=$!
echo "$WRITER_PID" > "$ROOT/writer.pid"
echo "$WRITER_CREDIT_PID" > "$ROOT/credit.pid"
for kind in writer credit; do
  for _ in $(seq 100); do [[ -s "$ROOT/$kind-grandchild.pid" ]] && break; sleep 0.1; done
  [[ -s "$ROOT/$kind-grandchild.pid" ]]
done
MERGER_WRITER_STOP_WAIT=2 request_durable_writer_stop
sleep 2   # the stop budget has elapsed during the slot drain
t0=$SECONDS
wait_durable_writer > "$ROOT/writer-stop.out"
(( SECONDS - t0 <= 8 ))
grep -qx 'restart: durable writer shutdown timed out; terminating publisher and credit processes' "$ROOT/writer-stop.out"
for kind in writer credit; do
  [[ -e "$ROOT/$kind.term" ]]
  for f in "$kind.pid" "$kind-transport.pid" "$kind-grandchild.pid"; do
    gone "$(cat "$ROOT/$f")" || { echo "$f survived"; exit 1; }
  done
done

# the restart block: bounded drain while the pollers run, then the pollers stop, then the exec
block=$(sed -n '/new version on main, restarting in place/,/exec bash "\$SELF"/p' "$repo/tools/merger_loop.sh")
grep -q 'restart_drain; stop_pollers' <<< "$block"
! grep -q 'wait_slots' <<< "$block"
[[ $(grep -c 'restart: exec new version' <<< "$block") == 1 ]]
awk '
  /request_durable_writer_stop/ { stop = NR }
  /restart_drain; stop_pollers/ { drain = NR }
  /wait_durable_writer/ { waited = NR }
  /exec bash/ { restart = NR }
  END { exit !(stop && stop < drain && drain < waited && waited < restart) }
' <<< "$block"
echo "restart drain: bounded slots and durable writer shutdown, stubborn process groups stopped, rows kept and requeued: passed."
