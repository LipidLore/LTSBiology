#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
sed -n '/^poll_finished_runs() {/,/^}/p' "$repo/tools/merger_loop.sh" > poll.sh
source poll.sh
ROOT=$PWD; REPO=fixture/repo
JQ_RUN='[.id, .head_sha, .run_attempt, .html_url, .updated_at, (.conclusion // ""), (.display_title // "")] | @tsv'
row() { printf '%s\t%040d\t%s\thttps://example.test/run/%s\tdate\t%s\tcheck-proof #%s\n' "$1" "$2" "$3" "$1" "$4" "$1"; }
gh() {
  echo "$2" >> calls
  if [[ "$2" = *'?status=success&per_page=100' ]]; then
    row 1 1 1 success
    [[ ${FAIL_LIST:-0} = 0 ]] || return 1
    row 2 2 1 success   # stale attempt
    row 3 9 1 success   # different head
    row 9 9 1 success   # unrelated
  elif [[ "$2" = *'?status=failure&per_page=100' ]]; then
    row 2 2 1 failure    # wrong attempt
    row 3 3 1 failure
    row 4 9 1 failure    # wrong head
    row 9 9 1 failure    # not a departure
    [[ ${FAIL_RED:-0} = 0 ]] || return 1
    row 3 3 1 failure    # duplicate on the listing
    row 6 6 1 failure
    row 7 7 1 failure
  else
    case "${2##*/}" in
      1) row 1 1 1 success ;;
      2) row 2 2 2 success ;;
      3) row 3 3 1 failure ;;
      6|7) row "${2##*/}" "${2##*/}" 1 failure ;;
      4) return 1 ;;   # transient error goes back on the watch list
      5) return 0 ;;   # cancelled; the individual query emits nothing
      *) exit 1 ;;
    esac
  fi
}
for n in 1 2 3 4 5; do
  attempt=1; [[ $n != 2 ]] || attempt=2
  row "$n" "$n" "$attempt" pending
done > prev_inprog.tsv
cut -f1 prev_inprog.tsv > prev_ids
: > now_ids
for mode in 0 1; do
  : > calls; : > watch.txt
  FAIL_LIST=$mode poll_finished_runs > results
  { row 1 1 1 success; row 2 2 2 success; row 3 3 1 failure; } > expected
  cmp expected results
  [[ $(cat watch.txt) = 4 ]]
  [[ $(wc -l < calls) -eq $(( 5 + mode )) ]]
done
# Compare the same production rows and watch entries with the optional page
# off, in use, unavailable after partial output, expired and budget-paused.
mkdir -p base/.github
for n in 6 7; do row "$n" "$n" 1 pending; done >> prev_inprog.tsv
cut -f1 prev_inprog.tsv > prev_ids
poll_finished_runs > base-results
for scenario in enabled partial expired malformed budget; do
  echo 4102444800 > base/.github/merger-failure-page
  fail_red=0
  case $scenario in
    partial) fail_red=1 ;;
    expired) echo 1000000000 > base/.github/merger-failure-page ;;
    malformed) echo '4102444800 extra' > base/.github/merger-failure-page ;;
    budget) touch budget_low ;;
  esac
  : > calls; : > watch.txt
  FAIL_RED=$fail_red poll_finished_runs > results
  cmp base-results results
  [[ $(cat watch.txt) = 4 ]]
  case $scenario in
    enabled) [[ $(wc -l < calls) -eq 5 ]] ;;
    partial) [[ $(wc -l < calls) -eq 8 ]] ;;
    *) [[ $(wc -l < calls) -eq 7 ]] ;;
  esac
done
rm -f budget_low
# An enabled page is unnecessary when success has left only three misses.
printf '5\n6\n7\n' > now_ids; : > calls
poll_finished_runs > results
[[ $(wc -l < calls) -eq 4 ]]
rm base/.github/merger-failure-page
head -n5 prev_inprog.tsv > prev.tmp; mv prev.tmp prev_inprog.tsv
cut -f1 prev_inprog.tsv > prev_ids
printf '4\n5\n' > now_ids; : > calls
poll_finished_runs > results
cmp expected results
[[ $(wc -l < calls) -eq 3 ]]
cp prev_ids now_ids; : > calls
poll_finished_runs > results
[[ ! -s calls && ! -s results ]]
# A run seen on two adjacent pages can still be active on the next poll.
row 1 1 1 pending > inprog.tsv
cat inprog.tsv inprog.tsv > prev_inprog.tsv
sed -n '/^      cut -f1 inprog.tsv /p' "$repo/tools/merger_loop.sh" > collect-ids.sh
source collect-ids.sh
: > calls
poll_finished_runs > results
[[ ! -s calls && ! -s results ]]
echo 'Grouped success lookups matched ordinary discovery through retries, missing runs and API errors.'

# Two inclusive subwindows cover a capped listing. Page 2 contains a
# non-first-page row, while the adjacent second starts a separate query.
sed -n '/^scan_window()/,/^scan() {/ { /^scan() {/!p; }' "$repo/tools/merger_loop.sh" > window.sh
source window.sh
ROOT=$PWD; JQ_RUN='.id'; REPO=fixture/repo
iso() { echo "$1"; }
gh() {
  local url="$2"
  if [[ "$url" == --paginate ]]; then url=$3; fi
  echo "${url##*created=}" >> windows
  case "${url##*created=}" in
    8..11) printf '1100\nignored initial page\n' ;;
    8..9) printf '101\nfirst\n';;
    '8..9&page=2') [[ ${FAIL_PAGE:-0} = 0 ]] && printf 'second\n' ;;
    10..11) printf '1\nlast\n';;
    *) return 1 ;;
  esac
}
: > windows
scan_window 8 11 > results
printf 'first\nsecond\nlast\n' > expected; cmp expected results
printf '8..11\n8..9\n8..9&page=2\n10..11\n' > expected; cmp expected windows
if FAIL_PAGE=1 scan_window 8 11 > results; then exit 1; fi
printf 'first\n' > expected; cmp expected results
: > windows; touch "$ROOT/budget_low"
if scan_window 8 11 > results; then exit 1; fi
[[ ! -s windows && ! -s results ]]

bash "$repo/tests/test_merger_step_reads.sh"
