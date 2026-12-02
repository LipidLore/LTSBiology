#!/usr/bin/env bash
# A failed `gh api` prints GitHub's error body on stdout, without a newline, even with --jq. On 30 Nov three 404 bodies
# (watched batch row ids read as run ids) were glued to the spooled row of run 46441276222 (#157494); the malformed-row
# guard then dropped the row and the run with it. The pollers pass on good answers only, the watch loop reads only run
# ids, and the dispatcher's input keeps the row behind any GitHub error body. Runs the real functions of
# tools/merger_loop.sh and tools/merger_pick.sh.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
ROOT=$(mktemp -d); trap 'rm -rf "$ROOT"' EXIT
cd "$ROOT"; mkdir -p done spool; touch pending.txt watch.txt
source "$repo/tools/merger_pick.sh"
for f in poll_finished_runs poll_watched_runs scan_window; do
  eval "$(sed -n "/^$f() {/,/^}/p" "$repo/tools/merger_loop.sh")"
  declare -F "$f" >/dev/null || { echo "missing $f"; exit 1; }
done
grep -q 'queue_input spool.list' "$repo/tools/merger_loop.sh" || { echo "dispatcher does not read through queue_input"; exit 1; }
REPO=o/r; JQ_RUN=x
body='{"message":"Not Found","documentation_url":"https://docs.github.com/rest","status":"404"}'
real=$(printf '46441276222\t0fece09db2b1a310b1525ee8c284c06954dd1a73\t1\thttps://github.com/lefttosolve2/open-math-agents/actions/runs/46441276222\t2026-11-30T14:41:18Z\tsuccess\tcheck-proof #157494\t')
good=$(printf '1002\t%040d\t1\turl\t2026-11-30T14:41:18Z\tsuccess\tcheck-proof #12\t' 1002)
gh() {
  echo "$*" >> calls
  case "$2" in
    repos/o/r/actions/runs/1002) printf '%s\n' "$good" ;;
    repos/o/r/actions/runs/*) printf '%s' "$body"; echo 'gh: Not Found (HTTP 404)' >&2; return 1 ;;
    *) return 1 ;;
  esac
}
# 1. departed runs: a 404 prints nothing and the run is watched again
printf '1001\n1002\n' > prev_ids; : > now_ids; : > prev_inprog.tsv
[[ $(poll_finished_runs) == "$good" && $(cat watch.txt) == 1001 ]]
# 2. watched ids: a batch row id is never read as a run, a 404 prints nothing
printf 'b157494-0fece09db2b1\n1001\n1002\n' > watch.cur; : > calls
[[ $(poll_watched_runs) == "$good" ]]
! grep -q b157494 calls
# 3. a failed later page of a scan returns 1 and spools no error body
gh() {
  case "$*" in
    *--paginate*) printf '%s' "$body"; return 1 ;;
    *) printf '150\n%s\n' "$good" ;;
  esac
}
iso() { date -u -d "@$1" +%FT%TZ; }
rc=0; out=$(scan_window 1796000000 1796000599) || rc=$?
[[ $rc == 1 && $out == "$good" ]]
# 4. the dispatcher's input: the saved row of 30 Nov (merger-state 43b55b300f7, line 30018) and a spool file ending in
# error bodies before a file with a row: every row comes out whole, and the ranked queue holds run 46441276222
QL=("$body$body$body$real"); QI=0
printf '%s\n%s%s' "$good" "$body" "$body" > spool/c.1
printf '%s\n' "$(printf '1003\t%040d\t1\turl\t2026-11-30T14:41:19Z\tsuccess\tcheck-proof #13\t' 1003)" > spool/c.2
ls spool/c.* > spool.list
queue_input spool.list > all.tsv
[[ $(wc -l < all.tsv) == 3 && $(head -1 all.tsv) == "$real" ]] && ! grep -q message all.tsv
rank_merger_queue; DROPPED=0; load_sorted_merger_queue
[[ ${#QL[@]} == 3 && $(printf '%s\n' "${QL[@]}" | cut -f1 | sort | tr '\n' ' ') == '1002 1003 46441276222 ' ]]
echo 'Spooled rows: no GitHub error body reaches the queue, and a row behind one is kept.'
