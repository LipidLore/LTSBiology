#!/usr/bin/env bash
# An unknown predecessor holds both candidates. Once it publishes its path, an
# unrelated writer can proceed. If it dies the kernel releases the lease.
set -eu -o pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
source "$root/tools/merger_order.sh"
ORDER_DIR=$(mktemp -d); ORDER_SEQ=0
trap 'rm -rf "$ORDER_DIR"' EXIT
ORDER_ROWS="$ORDER_DIR/rows"; mkdir "$ORDER_ROWS"
reserve_merger_turn "fixture" 1.1
first=$OMA_ORDER_TICKET
verdict() { read -r _ < "$ORDER_DIR/release"; }
mkfifo "$ORDER_DIR/release"
OMA_ORDER_MODE=use; ordered_verdict 1 fake 1 & owner=$!
exec {ORDER_FD}>&-
reserve_merger_turn "fixture" 2.1
second=$OMA_ORDER_TICKET
wait_for_turn() { python3 -I "$root/tools/merger_turn.py" use "$second" "$1"; }
wait_for_turn proofs/other.lean & independent=$!
wait_for_turn proofs/one.lean & competing=$!
sleep 0.3
kill -0 "$independent"; kill -0 "$competing"
printf 'proofs/one.lean\n' > "$first.path.tmp"; mv "$first.path.tmp" "$first.path"
await_exit() {
  for _ in {1..60}; do if ! kill -0 "$1" 2>/dev/null; then wait "$1"; return; fi; sleep 0.1; done
  return 1
}
await_exit "$independent"
kill -0 "$competing"
kill -KILL "$owner"; wait "$owner" 2>/dev/null || true
await_exit "$competing"
exec {ORDER_FD}>&-
# Check the actual control reader through a warm transition and expiry.
ROOT=$ORDER_DIR; mkdir -p "$ROOT/base/.github" "$ROOT/done" "$ROOT/spool"
NOW=1900000000; declare -A SPID=() SLOT_TICKET=()
control="$ROOT/base/.github/merger-review-order"
review_order_mode; [[ $OMA_ORDER_MODE = off ]]
echo 'use nonsense' > "$control"; review_order_mode; [[ $OMA_ORDER_MODE = off ]]
echo observe > "$control"; review_order_mode; [[ $OMA_ORDER_MODE = observe ]]
echo 'use 1900000030' > "$control"; SPID[1]=$$
review_order_mode; [[ $OMA_ORDER_MODE = observe ]]
SLOT_TICKET[1]=$first; review_order_mode; [[ $OMA_ORDER_MODE = use ]]
NOW=1900000030; review_order_mode; [[ $OMA_ORDER_MODE = off ]]
declare -A SLOT_FAST=([1]=1)
finish_trial_mode; [[ $OMA_ORDER_MODE = settle ]]
unset 'SLOT_FAST[1]'; review_order_mode; finish_trial_mode; [[ $OMA_ORDER_MODE = off ]]

# Recover the confirmed and provisional markers from an interrupted snapshot.
ORDER_ROWS="$ROOT/review-rows"; mkdir "$ORDER_ROWS" "$ROOT/snapshot"
head=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
row=$(printf '%s\t%s\t1\tlink\twhen\tsuccess\tcheck-proof #12' 123 "$head")
echo "$row" > "$ORDER_ROWS/123.1"; printf '123.1\nother.1\n' > "$ROOT/snapshot/done.list"
echo another > "$ROOT/snapshot/queue.tsv"
python3 -I "$root/tools/merger_turn.py" checkpoint "$ORDER_ROWS" "$ROOT/snapshot"
[[ $(head -1 "$ROOT/snapshot/queue.tsv") = "$row" && $(cat "$ROOT/snapshot/done.list") = other.1 ]]
python3 -I "$root/tools/merger_turn.py" checkpoint "$ORDER_ROWS" "$ROOT/snapshot"
[[ $(wc -l < "$ROOT/snapshot/queue.tsv") -eq 2 ]]
touch "$ROOT/done/123.1"; touch -t 202001010000 "$ORDER_ROWS/123.1"
now=$(date +%s)
python3 -I "$root/tools/merger_turn.py" recover "$ROOT" "$now" 123.1
[[ -f "$ROOT/done/123.1" ]]
python3 -I "$root/tools/merger_turn.py" recover "$ROOT" "$now"
[[ ! -e "$ROOT/done/123.1" && $(cat "$ROOT"/spool/c.*) = "$row" && -s "$ORDER_ROWS/123.1" ]]
python3 -I "$root/tools/merger_turn.py" recover "$ROOT" "$now"
[[ $(ls "$ROOT"/spool/c.* | wc -l) -eq 1 ]]
touch "$ROOT/done/pr.12.$head"
python3 -I "$root/tools/merger_turn.py" recover "$ROOT" "$now"
[[ -s "$ORDER_ROWS/123.1" ]]
# Only the trusted worker can acknowledge this row, including an already-done head.
verdict() { return 0; }
reserve_merger_turn "$row" 123.1
ordered_verdict 123 fake 1 & ack=$!
exec {ORDER_FD}>&-
wait "$ack"; [[ ! -e "$ORDER_ROWS/123.1" ]]
# Keep all failed attempts eligible. Each must get a retry even when the
# earliest run IDs have already failed again by the next sweep.
rm -f "$ROOT"/spool/c.*
for n in {101..124}; do
  printf '%s\t%s\t1\tlink\twhen\tsuccess\tcheck-proof #%s\n' "$n" "$head" "$n" > "$ORDER_ROWS/$n.1"
  touch -t 202001010000 "$ORDER_ROWS/$n.1"
done
for pass in 1 2 3; do
  python3 -I "$root/tools/merger_turn.py" recover "$ROOT" "$now"
  retries=("$ROOT"/spool/c.*)
  [[ ${#retries[@]} -eq 8 ]]
  for retry in "${retries[@]}"; do
    n=$(cut -f1 "$retry")
    echo "$n" >> "$ROOT/rotation"
    touch -t 202001020000 "$ORDER_ROWS/$n.1"
    rm "$retry"
  done
done
[[ $(sort -u "$ROOT/rotation" | wc -l) -eq 24 ]]

# Observe the lease at the first PR read in the real worker. A closed PR
# lets the worker finish through its normal path without touching GitHub.
(
  cd "$ROOT"
  mkdir -p work_2/artifact
  cd work_2
  echo 12 > artifact/pr.txt
  export OMA_ORDER_TICKET="$first" OMA_ORDER_MODE=use GITHUB_WORKSPACE="$ROOT" REPO=owner/repo
  gh() {
    [[ $# == 2 && $1 == api && $2 == repos/owner/repo/pulls/12 ]] || return 1
    if [[ -f $OMA_ORDER_TICKET.path ]]; then cat "$OMA_ORDER_TICKET.path"; else echo waiting; fi > observed
    echo '{"state":"closed"}'
  }
  export -f gh
  policy="$ROOT/base/.github/merger-early-rejections"
  check_early() {
    rm -f "$OMA_ORDER_TICKET.path" observed
    printf '%s\n' "$1" > artifact/verdict.json
    bash "$root/tools/verdict_one.sh" >/dev/null
    [[ $(cat observed) == "$2" ]]
  }
  rejection='{"verdict":"rejected"}'
  check_early "$rejection" waiting
  echo 'use 2 4102444800' > "$policy"
  check_early "$rejection" none
  for artifact in '{"verdict":"accepted"}' '{"verdict":"fault"}' '{}' 'broken' $'{}\n{"verdict":"rejected"}'; do
    check_early "$artifact" waiting
  done
  OMA_ORDER_MODE=observe check_early "$rejection" waiting
  for setting in 'use 1 4102444800' 'use 2 1000000000' 'use 2 4102444800 extra'; do
    echo "$setting" > "$policy"
    check_early "$rejection" waiting
  done
)
# A deleted pull request answers 404 on pulls/<n> and issues/<n> for good while the repository answers: dropped like a
# closed one (exit 0), but only at a second 404 sighting OMA_GONE_AFTER after the first (tests/test_merger_gone.sh).
# Any other failure, a first or early sighting, or a 404 that does not repeat keeps exit 1 so the row is retried.
(
  cd "$ROOT"
  mkdir -p work_3/artifact
  cd work_3
  echo 12 > artifact/pr.txt
  echo '{"verdict":"accepted"}' > artifact/verdict.json
  export GITHUB_WORKSPACE="$ROOT" REPO=owner/repo OMA_GONE_AFTER=600 GH_GET_PAUSE=0 HEAD_SHA=$head
  unset OMA_ORDER_TICKET OMA_ORDER_MODE
  gh() {
    echo "$*" >> calls
    case "$2" in
      repos/owner/repo/pulls/12) [[ -e pull.ok ]] && { echo '{"state":"closed"}'; return 0; }
        [[ -e pull.once ]] && touch pull.ok
        echo '{"message":"Not Found","status":"404"}'; echo "gh: $(cat pull.err) (HTTP $(cat pull.code))" >&2; return 1 ;;
      repos/owner/repo/issues/12) [[ -e issue.ok ]] && { echo '{}'; return 0; }
        echo 'gh: Not Found (HTTP 404)' >&2; return 1 ;;
      repos/owner/repo) [[ -e repo.bad ]] && return 1; echo owner/repo ;;
      *) return 1 ;;
    esac
  }
  export -f gh
  gone_case() {  # $1 expected exit status
    local rc=0
    bash "$root/tools/verdict_one.sh" > out 2> err || rc=$?
    [[ $rc == "$1" ]]
  }
  seen_long_ago() { mkdir -p "$ROOT/gone-prs"; echo $(( $(date -u +%s) - 700 )) > "$ROOT/gone-prs/12"; }
  echo 'Not Found' > pull.err; echo 404 > pull.code
  rm -f "$ROOT/gone-prs/12"; gone_case 1; [[ -s "$ROOT/gone-prs/12" && $(grep -c 'issues/12' calls) == 0 ]]
  gone_case 1; [[ $(grep -c 'issues/12' calls) == 0 ]]
  : > calls; seen_long_ago
  gone_case 0; grep -q 'skip: pull request #12 not found (deleted)' out
  [[ $(grep -c 'pulls/12' calls) == 1 && $(grep -c 'issues/12' calls) == 1 && ! -e "$ROOT/gone-prs/12" ]]
  seen_long_ago; touch issue.ok; gone_case 1; rm issue.ok
  touch repo.bad; gone_case 1; rm repo.bad
  touch pull.ok; gone_case 0; rm -f pull.ok; [[ ! -e "$ROOT/gone-prs/12" ]]
  : > calls; echo 'Server Error' > pull.err; echo 502 > pull.code
  gone_case 1; grep -q 'HTTP 502' err
  # gh_get retries a 5xx in place (three reads), then the row is left for a retry; no gone check, no sighting
  [[ $(grep -cx 'api repos/owner/repo/pulls/12' calls) == 3 && $(awk 'END {print NR}' calls) == 3 && ! -e "$ROOT/gone-prs/12" ]]
)
# A saved batch row without its trusted verdict file (issue #150007). The real verdict() from merger_loop.sh decides:
# acknowledged when the head is given, released to the census when no artifact can reach this runner, kept otherwise.
(
  eval "$(sed -n '/^verdict() {/,/^}/p' "$root/tools/merger_loop.sh")"
  ROOT="$ORDER_DIR/stranded"; ORDER_ROWS="$ROOT/review-rows"; ORDER_DIR="$ROOT/tickets"; ORDER_SEQ=0
  mkdir -p "$ROOT/done" "$ROOT/spool" "$ROOT/base/.github" "$ROOT/base_1" "$ORDER_ROWS" "$ORDER_DIR"
  START=1900000000
  recovery="$ROOT/base/.github/merger-batch-recovery"
  url=https://github.com/owner/repo/actions/runs/4242
  stranded_case() {  # $1 PR, $2 verdict time, $3 row id (default: the one batch_verdicts.sh makes)
    local pr=$1 sha id row child
    sha=$(printf '%040x' "$pr"); id=${3:-b$pr-${sha:0:12}}
    row=$(printf '%s\t%s\t3\t%s#pr-%s-%s\t%s\tsuccess\tbatch #%s\tbatch' "$id" "$sha" "$url" "$pr" "${sha:0:12}" "$2" "$pr")
    reserve_merger_turn "$row" "$id.3"; touch "$ROOT/done/$id.3"
    ordered_verdict "$id" "$sha" 3 "$url#pr-$pr-${sha:0:12}" 0 1 success "batch #$pr" batch & child=$!
    exec {ORDER_FD}>&-
    wait "$child"
    CASE_ID=$id
  }
  kept() { [[ -s "$ORDER_ROWS/$CASE_ID.3" && ! -e "$ROOT/done/$CASE_ID.3" ]]; }
  released() { [[ ! -e "$ORDER_ROWS/$CASE_ID.3" && -e "$ROOT/done/$CASE_ID.3" ]]; }
  old=2026-11-29T14:07:22Z; recent=$(date -u -d "@$(( START - 600 ))" +%FT%TZ)
  # the head already has its verdict: acknowledged, whatever its age
  touch "$ROOT/done/pr.11.$(printf '%040x' 11)"
  stranded_case 11 "$recent"; released; grep -q 'head already given' "$ROOT/vlog.txt"
  # a recent verdict can still be reloaded by the batch poll: kept, logged once
  stranded_case 12 "$recent"; kept
  stranded_case 12 "$recent"; kept; [[ $(grep -c "row $CASE_ID.3: batch verdict not on this runner yet" "$ROOT/vlog.txt") == 1 ]]
  # older than the reload window and no recovery entry: released to the census (the run marker stays for it)
  stranded_case 13 "$old"; released; grep -q "#13 row $CASE_ID.3: .* left to the census" "$ROOT/vlog.txt"
  # an unexpired recovery entry for its run keeps it; an expired one, another run or a malformed line does not
  echo "4242 $(( $(date +%s) + 3600 ))" > "$recovery"; stranded_case 14 "$old"; kept
  for setting in "4242 $(( $(date +%s) - 60 ))" "4243 $(( $(date +%s) + 3600 ))" "4242 $(( $(date +%s) + 3600 )) extra"; do
    echo "$setting" > "$recovery"; stranded_case 15 "$old"; released
  done
  # a row whose id does not match its title and head is only ever kept, even when that head is given
  touch "$ROOT/done/pr.16.$(printf '%040x' 16)"
  stranded_case 16 "$old" "b99-$(printf '%040x' 16 | cut -c1-12)"; kept
  # a saved batch row whose head moved, or whose pull request was closed or deleted, is dropped; an open one at this
  # head, a stale or empty listing, or a listing taken too soon after the verdict keeps it (batch_row_dead)
  REPO=owner/repo
  gh() {
    echo "$*" >> "$ROOT/gh-calls"
    case "$2" in
      repos/owner/repo/pulls/*) case "$(cat "$ROOT/pull-state")" in
          404) echo 'gh: Not Found (HTTP 404)'; return 1 ;;
          502) echo 'gh: Server Error (HTTP 502)'; return 1 ;;
          *) cat "$ROOT/pull-state" ;;
        esac ;;
      repos/owner/repo/issues/*) echo 'gh: Not Found (HTTP 404)' >&2; return 1 ;;
      repos/owner/repo) echo owner/repo ;;
      *) return 1 ;;
    esac
  }
  mkdir -p "$ROOT/batchv"; refs="$ROOT/batchv/refs.txt"
  listing() {  # $1 PR, $2 its head ref, $3 merge ref present (1/0)
    { printf '%s\trefs/pull/%s/head\n' "$(printf '%040x' 999)" 1"$1"
      printf '%s\trefs/pull/%s/head\n' "$2" "$1"
      if [[ $3 == 1 ]]; then printf '%s\trefs/pull/%s/merge\n' "$(printf '%040x' 7)" "$1"; fi; } > "$refs"
  }
  echo "4242 $(( $(date +%s) + 3600 ))" > "$recovery"
  moved=$(printf 'cafe%.0s' {1..10}); other=$(printf 'beef%.0s' {1..10})
  dead_case() {  # $1 PR, $2 head ref (moved/same), $3 merge ref, $4 PR state for the REST read
    local sha; sha=$(printf '%040x' "$1")
    listing "$1" "$([[ $2 == same ]] && echo "$sha" || echo "$moved")" "$3"
    echo "$4" > "$ROOT/pull-state"; : > "$ROOT/gh-calls"
    stranded_case "$1" "$old"
  }
  dead_case 21 moved 1 unused; released; grep -q "#21 row $CASE_ID.3: head moved to cafecafecafe, saved batch row dropped" "$ROOT/vlog.txt"
  [[ ! -s "$ROOT/gh-calls" ]]
  dead_case 22 same 1 unused; kept; [[ ! -s "$ROOT/gh-calls" ]]
  dead_case 23 same 0 "closed $(printf '%040x' 23)"; released; grep -q "#23 row $CASE_ID.3: pull request closed" "$ROOT/vlog.txt"
  dead_case 24 same 0 "open $other"; released; grep -q "#24 row $CASE_ID.3: head moved to beefbeefbeef" "$ROOT/vlog.txt"
  dead_case 25 same 0 "open $(printf '%040x' 25)"; kept
  dead_case 26 same 0 404; released; grep -q "#26 row $CASE_ID.3: pull request not found (deleted)" "$ROOT/vlog.txt"
  dead_case 27 same 0 502; kept
  touch "$ROOT/budget_low"; dead_case 28 same 0 "closed $(printf '%040x' 28)"; kept; [[ ! -s "$ROOT/gh-calls" ]]; rm "$ROOT/budget_low"
  # no evidence: the listing is old, empty, or taken before the verdict was 5 minutes old; the PR is not listed
  listing 29 "$moved" 1; touch -d '-11 minutes' "$refs"; stranded_case 29 "$old"; kept
  listing 30 "$moved" 1; : > "$refs"; stranded_case 30 "$old"; kept
  dead_case 31 moved 1 unused; released
  listing 32 "$moved" 1; stranded_case 32 "$(date -u -d '-2 minutes' +%FT%TZ)"; kept
  listing 33 "$moved" 1; sed -i '/pull\/33\//d' "$refs"; stranded_case 33 "$old"; kept
  # a near-miss PR number never counts as this PR's head
  listing 340 "$moved" 1; stranded_case 34 "$old"; kept
  unset -f gh
  # recover(): saved batch rows whose verdict file has arrived go back first and outside the allowance of 8
  rm -rf "$ORDER_ROWS" "$ROOT"/spool/c.*; mkdir "$ORDER_ROWS"
  for n in {201..230}; do
    sha=$(printf '%040x' "$n"); id="b$n-${sha:0:12}"
    printf '%s\t%s\t3\t%s#pr-%s-%s\t%s\tsuccess\tbatch #%s\tbatch\n' "$id" "$sha" "$url" "$n" "${sha:0:12}" "$old" "$n" > "$ORDER_ROWS/$id.3"
    touch -t 202001010000 "$ORDER_ROWS/$id.3"
    if (( n > 220 )); then mkdir -p "$ROOT/batch/$id"; echo '{"verdict":"accepted"}' > "$ROOT/batch/$id/verdict.json"; fi
  done
  python3 -I "$root/tools/merger_turn.py" recover "$ROOT" "$(date +%s)"
  [[ $(cat "$ROOT"/spool/c.* | wc -l) == 18 ]]
  [[ $(cat "$ROOT"/spool/c.* | cut -f7 | sed 's/batch #//' | awk '$1 > 220' | wc -l) == 10 ]]
  [[ $(ls "$ORDER_ROWS" | wc -l) == 30 ]]
  # failed reviews keep their own 8 retries a minute however many batch rows wait for their files, and those rows keep
  # theirs: 20 failed check-proof reviews older than every batch row still leave 8 batch rows a retry
  rm -f "$ROOT"/spool/c.*
  for n in {301..320}; do
    printf '%s\t%s\t1\tlink\twhen\tsuccess\tcheck-proof #%s\n' "$n" "$(printf '%040x' "$n")" "$n" > "$ORDER_ROWS/$n.1"
    touch -t 201901010000 "$ORDER_ROWS/$n.1"
  done
  touch -t 202001010000 "$ORDER_ROWS"/b*
  python3 -I "$root/tools/merger_turn.py" recover "$ROOT" "$(date +%s)"
  [[ $(cat "$ROOT"/spool/c.* | wc -l) == 26 ]]
  [[ $(cat "$ROOT"/spool/c.* | grep -c 'check-proof #3[0-9][0-9]$') == 8 ]]
  [[ $(cat "$ROOT"/spool/c.* | cut -f7 | sed -n 's/^batch #//p' | awk '$1 <= 220' | wc -l) == 8 ]]
)
echo 'Verified ordering, observation, trial expiry, recovery of an interrupted review, stranded and dead batch rows, deleted pull requests, and the split retry allowance.'
