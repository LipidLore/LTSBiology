#!/usr/bin/env bash
# tools/batch_census.sh lists check-proof runs in 15-minute slices after the first census (GitHub returns at most
# 1,000 runs per query), and puts heads check-proof accepted into rej.tsv next to the ones it rejected, so the batch
# shards skip both. The green runs themselves still reach the merger through its own queue, which this does not touch.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
now=$(date -u +%s); cursor=$(( now - 3600 ))
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }
H1=$(printf 'a%.0s' {1..40}); H2=$(printf 'b%.0s' {1..40}); H3=$(printf 'c%.0s' {1..40}); H4=$(printf 'd%.0s' {1..40})
H5=$(printf 'e%.0s' {1..40}); H6=$(printf 'f%.0s' {1..40}); H7=$(printf '7%.0s' {1..40}); H8=$(printf '8%.0s' {1..40})
H9=$(printf '9%.0s' {1..40})
export H4 H5 H6 H7 H8 H9
export GAP_START=$(( cursor + 900 )) FIXTURE_NOW=$now REAL_DATE
REAL_DATE=$(command -v date)
# The previous census has a known rejection outside the look-back.
mkdir -p "$T/prev"; iso "$cursor" > "$T/prev/cursor"; : > "$T/prev/done.tsv"; : > "$T/prev/rej.tsv"; : > "$T/prev/verdicts.jsonl"
printf '22\t%s\t%s\n' "$H5" "$(iso $((cursor - 32400)))" > "$T/prev/rej.tsv"
(cd "$T/prev" && python3 -c 'import zipfile; z=zipfile.ZipFile("prev.zip","w"); [z.write(f) for f in ("cursor","done.tsv","rej.tsv","verdicts.jsonl")]')
# check-proof runs: a rejection 5 h before the cursor, an acceptance 30 min before it, an acceptance after it,
# and an acceptance 3 h before the cursor (older than the one-hour look-back for green runs: not listed again)
cat > "$T/runs.json" <<EOF
[{"display_title":"check-proof #11","head_sha":"$H1","created_at":"$(iso $((cursor - 18000)))","conclusion":"failure"},
 {"display_title":"check-proof #12","head_sha":"$H2","created_at":"$(iso $((cursor - 1800)))","conclusion":"success"},
 {"display_title":"check-proof #13","head_sha":"$H3","created_at":"$(iso $((cursor + 600)))","conclusion":"success"},
 {"display_title":"check-proof #14","head_sha":"$H4","created_at":"$(iso $((cursor - 10800)))","conclusion":"success"},
 {"display_title":"check-proof #7","head_sha":"$H6","created_at":"$(iso $((GAP_START + 10)))","run_attempt":2,"conclusion":"failure"},
 {"display_title":"check-proof #9","head_sha":"$H7","created_at":"$(iso $((GAP_START + 50)))","conclusion":"failure"},
 {"display_title":"check-proof #11","head_sha":"$H1","created_at":"$(iso $((GAP_START + 2000)))","conclusion":"failure"}]
EOF
cat > "$T/gh" <<'EOF'
#!/usr/bin/env bash
[[ $1 == api ]] || exit 9; shift
url="" jq="."
while (( $# )); do case $1 in --paginate) ;; -H) shift ;; --jq) jq=$2; shift ;; *) url=$1 ;; esac; shift; done
echo "$url" >> "$FAKE/calls"
case $url in
  *actions/artifacts\?name=*) [[ -n ${FAIL_ARTIFACTS:-} ]] && { echo 'HTTP 502' >&2; exit 1; } ;;&
  *actions/artifacts\?name=bcensus*)
    if [[ -n ${NO_CHECKPOINT:-} ]]; then body='{"artifacts":[]}'
    elif [[ -n ${EARLY_FIXTURE:-} ]]; then
      body='{"artifacts":[{"id":9,"expired":false,"workflow_run":{"id":9}},{"id":8,"expired":false,"workflow_run":{"id":8}},{"id":1,"expired":false,"workflow_run":{"id":7}}]}'
    else body='{"artifacts":[{"id":1,"expired":false,"workflow_run":{"id":7}}]}'; fi ;;
  *actions/artifacts\?name=bv-0*)
    if [[ ${EARLY_FIXTURE:-} == yes ]]; then body='{"artifacts":[{"id":2,"expired":false,"workflow_run":{"id":7}}]}'
    else body='{"artifacts":[]}'; fi ;;
  *actions/artifacts\?name=*) body='{"artifacts":[]}' ;;
  */actions/runs/7) body='{"id":7,"path":".github/workflows/batch-check.yml","head_branch":"main","event":"schedule","repository":{"full_name":"o/r"},"head_repository":{"full_name":"o/r"}}' ;;
  */actions/runs/8) body='{"id":8,"path":".github/workflows/batch-check.yml","head_branch":"main","event":"pull_request","repository":{"full_name":"o/r"},"head_repository":{"full_name":"o/r"}}' ;;
  */actions/artifacts/1/zip) cat "${CHECKPOINT_ZIP:-$FAKE/prev/prev.zip}"; exit 0 ;;
  */actions/artifacts/2/zip) cat "$FAKE/prev/prev.zip"; exit 0 ;;
  *check-proof.yml/runs\?status=*)
    # FAIL_FIRST: the first attempt of every slice of that status fails; FAIL_ALWAYS: every attempt does
    if [[ -n ${FAIL_ALWAYS:-} && $url == *status=$FAIL_ALWAYS* ]]; then exit 1; fi
    if [[ -n ${FAIL_ALL:-} ]]; then exit 1; fi
    # FAIL_OVER: a window of rejections longer than that many seconds always fails (GitHub's 502 on busy hours)
    if [[ -n ${FAIL_ONLY_FROM:-} && $url == *status=failure* ]]; then
      [[ $url == *"created=$FAIL_ONLY_FROM.."* ]] && exit 1
    elif [[ -n ${FAIL_OVER:-} && $url == *status=failure* ]]; then
      r=${url#*created=}; (( $(date -u -d "${r#*..}" +%s) - $(date -u -d "${r%..*}" +%s) > FAIL_OVER )) && exit 1
    fi
    if [[ -n ${FAIL_FIRST:-} && $url == *status=$FAIL_FIRST* ]] && ! grep -qxF "$url" "$FAKE/failed" 2>/dev/null; then
      echo "$url" >> "$FAKE/failed"; exit 1
    fi
    st=${url#*status=}; st=${st%%&*}; range=${url#*created=}; from=${range%..*}; to=${range#*..}
    body=$(jq -c --arg s "$st" --arg f "$from" --arg t "$to" '{workflow_runs: [.[] | select(.conclusion == $s and .created_at >= $f and .created_at <= $t)]}' "$FAKE/runs.json")
    if [[ -n ${FAIL_PAGE_TWO:-} && $st == failure && $from == "$(date -u -d "@$GAP_START" +%FT%TZ)" ]]; then
      jq -r "$jq" <<< "$(jq -c '{workflow_runs: [.workflow_runs[-1]]}' <<< "$body")"
      echo 'HTTP 502 on page two' >&2; exit 1
    fi ;;
  *check-proof.yml/runs\?head_sha=*)
    case $url in
      *"head_sha=$H6&"*) body='{"total_count":1,"workflow_runs":[]}' ;; # incomplete exact-head response
      *"head_sha=$H7&"*) echo 'HTTP 502 on exact-head read' >&2; exit 1 ;;
      *"head_sha=$H5&"*) exit 7 ;; # a previously rejected head should never be queried
      *"head_sha=$H4&"*) body="{\"total_count\":1,\"workflow_runs\":[{\"display_title\":\"check-proof #14\",\"head_sha\":\"$H4\",\"status\":\"completed\",\"conclusion\":\"success\"}]}" ;;
      *"head_sha=$H8&"*) body="{\"total_count\":1,\"workflow_runs\":[{\"display_title\":\"check-proof #21\",\"head_sha\":\"$H8\",\"status\":\"completed\",\"conclusion\":\"failure\"}]}" ;;
      *) body='{"total_count":0,"workflow_runs":[]}' ;;
    esac ;;
  search/issues*) body='{"items":[]}' ;;
  *) exit 1 ;;
esac
jq -r "$jq" <<< "$body"
EOF
chmod +x "$T/gh"; mkdir -p "$T/bin"; ln -s "$T/gh" "$T/bin/gh"
cat > "$T/bin/date" <<'EOF'
#!/usr/bin/env bash
if [[ $* == '-u +%s' ]]; then echo "$FIXTURE_NOW"; else exec "$REAL_DATE" "$@"; fi
EOF
chmod +x "$T/bin/date"
early_seed() {
  PATH="$T/bin:$PATH" FAKE=$T GH_TOKEN=x REPO=o/r OUT="$T/early" GITHUB_RUN_ID=9 \
    EARLY_FIXTURE="$1" bash "$repo/tools/batch_census.sh" --early-seed
}
early_seed yes
[[ -f "$T/early/census/rej.tsv" && -f "$T/early/shard/done.tsv" ]]
! grep -qE '/actions/runs/9|/actions/artifacts/(8|9)/zip|check-proof.yml' "$T/calls"
rm -rf "$T/early"
if early_seed no-shard; then echo 'accepted an incomplete early seed'; exit 1; fi
: > "$T/calls"
PATH="$T/bin:$PATH" FAKE=$T GH_TOKEN=x REPO=o/r OUT="$T/out" MAX_SHARDS=2 GITHUB_SERVER_URL="$T/nowhere" \
  bash "$repo/tools/batch_census.sh" > "$T/log" 2>&1 || { cat "$T/log"; exit 1; }
rej="$T/out/rej.tsv"
grep -q "^11	$H1	" "$rej"                       # the rejection, as before
grep -q "^12	$H2	" "$rej" && grep -q "^13	$H3	" "$rej"   # the acceptances: skipped by the shards
! grep -q "^14	" "$rej"                           # older than the look-back for green runs
# 15-minute slices, newest first: the failure listing reaches back 6 h before the cursor, the success listing 1 h
grep 'status=failure' "$T/calls" | head -n 1 | grep -q "created=$(iso $((now - 900)))..$(iso "$now")"
grep 'status=failure' "$T/calls" | tail -n 1 | grep -q "created=$(iso $((cursor - 21600)))..$(iso $((cursor - 21600 + 900)))"
grep 'status=success' "$T/calls" | head -n 1 | grep -q "created=$(iso $((now - 900)))..$(iso "$now")"
grep 'status=success' "$T/calls" | tail -n 1 | grep -q "created=$(iso $((cursor - 3600)))..$(iso $((cursor - 2700)))"
[[ $(grep -c 'status=failure' "$T/calls") -ge 28 && $(grep -c 'status=success' "$T/calls") -ge 8 ]]
[[ $(cat "$T/out/cursor") == "$(iso "$now")" ]]
cp "$rej" "$T/control-rej"; cp "$T/out/cursor" "$T/control-cursor"
# the first census (no previous one) keeps 6-hour slices and lists no green runs
rm -rf "$T/out"; : > "$T/calls"
NO_CHECKPOINT=1 PATH="$T/bin:$PATH" FAKE=$T GH_TOKEN=x REPO=o/r OUT="$T/out" MAX_SHARDS=2 GITHUB_SERVER_URL="$T/nowhere" \
  bash "$repo/tools/batch_census.sh" > "$T/log" 2>&1 || { cat "$T/log"; exit 1; }
! grep -q 'status=success' "$T/calls"
grep 'status=failure' "$T/calls" | head -n 1 | grep -q "created=$(iso $((now - 21600)))..$(iso "$now")"
grep 'status=failure' "$T/calls" | tail -n 1 | grep -q "created=2026-11-24T18:00:00Z\.\."
# A slice that fails once is retried. A lasting failure in either scan is recorded.
run() { rm -rf "$T/out"; : > "$T/calls"; rm -f "$T/failed"; PATH="$T/bin:$PATH" FAKE=$T GH_TOKEN=x REPO=o/r OUT="$T/out" \
  MAX_SHARDS=2 GITHUB_SERVER_URL="$T/nowhere" CENSUS_RETRY_PAUSE=0 "$@" bash "$repo/tools/batch_census.sh" > "$T/log" 2>&1; }
run env FAIL_FIRST=failure; grep -q "^11	$H1	" "$T/out/rej.tsv" && grep -q "^12	$H2	" "$T/out/rej.tsv"
run env FAIL_ALWAYS=success CENSUS_SPLIT_BUDGET=-1
grep -q "^11	$H1	" "$T/out/rej-partial.tsv" && ! grep -q "^12	" "$T/out/rej-partial.tsv"
grep -q "^success	" "$T/out/rejection-gaps.tsv"
# a window of rejections that keeps failing is read in 5-minute parts: nothing is lost
run env FAIL_OVER=300 || { cat "$T/log"; exit 1; }
grep -q "^11	$H1	" "$T/out/rej.tsv" && grep -q "^12	$H2	" "$T/out/rej.tsv"
grep -q "read in 300-second parts" "$T/log"
grep 'status=failure' "$T/calls" | grep -q "created=$(iso $((cursor - 21600)))..$(iso $((cursor - 21600 + 300)))"
[[ ! -e "$T/out/rejection-gaps.tsv" ]]
# ... and in 1-minute parts when 5 minutes still fail
run env FAIL_OVER=60 || { cat "$T/log"; exit 1; }
grep -q "^11	$H1	" "$T/out/rej.tsv" && grep -q "read in 60-second parts" "$T/log"
# Rejections in the normal look-back remain pending even when a later green run is readable.
run env FAIL_ALWAYS=failure CENSUS_SPLIT_BUDGET=-1
grep -q "^failure	" "$T/out/rejection-gaps.tsv"
[[ ! -e "$T/out/rej.tsv" ]]
! grep -q "^11	" "$T/out/rej-partial.tsv" && grep -q "^12	$H2	" "$T/out/rej-partial.tsv"
[[ $(cat "$T/out/cursor") == "$(iso "$cursor")" ]]
# nothing readable at all: the cursor stays where the previous census left it (never moves backwards or empties)
run env FAIL_ALWAYS=failure FAIL_ALL=1 || { cat "$T/log"; exit 1; }
[[ $(cat "$T/out/cursor") == "$(iso "$cursor")" ]]
# the split stops after its time budget: the remaining window is saved for replay
run env FAIL_OVER=300 CENSUS_SPLIT_BUDGET=-1 || { cat "$T/log"; exit 1; }
! grep -q "second parts" "$T/log" && grep -q "failure history incomplete" "$T/log"
# An incomplete first census still finishes (the shards run on what it read), but saves no cursor: the next census
# starts from the beginning again.
run env NO_CHECKPOINT=1 FAIL_PAGE_TWO=1 FAIL_ALL=1 CENSUS_SPLIT_BUDGET=-1 || { cat "$T/log"; exit 1; }
grep -q "bootstrap incomplete" "$T/log"
[[ ! -e "$T/out/cursor" && -s "$T/out/rejection-gaps.tsv" && -e "$T/out/rej-partial.tsv" && -e "$T/out/done.tsv" ]]
# Every call fails, artifact listings included: the census still finishes and writes its artifact.
run env FAIL_ARTIFACTS=1 FAIL_ALL=1 || { cat "$T/log"; exit 1; }
grep -q "cannot list artifacts named bcensus" "$T/log"
[[ ! -e "$T/out/cursor" && -s "$T/out/rejection-gaps.tsv" && -e "$T/out/rej-partial.tsv" && -e "$T/out/verdicts.jsonl" ]]
# With a checkpoint and every listing failing, the previous cursor and rejections are kept and the gap covers the
# whole look-back.
run env FAIL_ALL=1 CENSUS_SPLIT_BUDGET=-1 || { cat "$T/log"; exit 1; }
[[ $(cat "$T/out/cursor") == "$(iso "$cursor")" ]] && grep -q "^22	$H5	" "$T/out/rej-partial.tsv"
grep -qx "$(printf 'failure\t%s\t%s' $((cursor - 21600)) "$now")" "$T/out/rejection-gaps.tsv"
# after the split budget a failing window costs one request: no retries
[[ $(grep -c 'status=failure' "$T/calls") == 28 ]]
# The listing budget: once spent, nothing more is asked for and the rest is saved as a gap; the census finishes.
run env CENSUS_LIST_BUDGET=-1 CENSUS_SUCCESS_BUDGET=-1 || { cat "$T/log"; exit 1; }
! grep -q 'check-proof.yml/runs?status=' "$T/calls"
grep -q "failure listing budget spent" "$T/log"
grep -qx "$(printf 'failure\t%s\t%s' $((cursor - 21600)) "$now")" "$T/out/rejection-gaps.tsv"
grep -qx "$(printf 'success\t%s\t%s' $((cursor - 3600)) "$now")" "$T/out/rejection-gaps.tsv"
[[ $(cat "$T/out/cursor") == "$(iso "$cursor")" ]]
# A failing window does not stop the scan: older windows are still read, and the gap spans only what failed.
run env FAIL_OVER=0 FAIL_ONLY_FROM="$(iso $((now - 1800)))" CENSUS_SPLIT_BUDGET=-1 || { cat "$T/log"; exit 1; }
grep -q "^11	$H1	" "$T/out/rej-partial.tsv"
grep -qx "$(printf 'failure\t%s\t%s' $((now - 1800)) $((now - 900)))" "$T/out/rejection-gaps.tsv"
[[ $(cat "$T/out/cursor") == "$(iso $((now - 1800)))" ]]   # the cursor moves up to the gap, never past it

# Fail after receiving one page, after advancing beyond the previous cursor.
# The missing page includes a rerun for old PR #7, with a much older head.
run env FAIL_PAGE_TWO=1 CENSUS_SPLIT_BUDGET=-1
[[ $(grep -c "HTTP 502 on page two" "$T/log") == 1 ]]
[[ $(cat "$T/out/cursor") == "$(iso "$GAP_START")" ]]
[[ $(cat "$T/out/rejection-gaps.tsv") == "$(printf 'failure\t%s\t%s' "$GAP_START" $((GAP_START + 900)))" ]]
grep -q "^22	$H5	" "$T/out/rej-partial.tsv"
if grep -Eq '^(7|9)[[:space:]]' "$T/out/rej-partial.tsv"; then
  echo "a partially read window leaked into the checkpoint" >&2; exit 1
fi
(cd "$T/out" && zip -q "$T/interrupted.zip" cursor done.tsv rej-partial.tsv rejection-gaps.tsv verdicts.jsonl)
(
  export BC="$T/worker" BATCH_CENSUS="$T/out" WS="$repo" GH_TOKEN=x GITHUB_REPOSITORY=o/r
  export FAKE=$T PATH="$T/bin:$PATH" BATCH_DEADLINE=$(( now + 2700 ))
  mkdir -p "$BC"
  cp "$BATCH_CENSUS/rej-partial.tsv" "$BC/rej.tsv"
  sed '/^case "$CMD" in/,$d' "$repo/tools/batch_check.sh" > "$T/shard.sh"
  source "$T/shard.sh"
  printf '%s\t%s\t%s\t1\tproofs/%s.lean\t1\n' \
    m7 "$H6" 1 a m8 "$H6" 2 a m9 "$H7" 3 b m10 "$H4" 4 c m21 "$H8" 5 d m22 "$H5" 6 e m23 "$H9" 7 g > "$BC/meta.tsv"
  git() {
    for item in "7 $H6" "8 $H6" "9 $H7" "10 $H4" "21 $H8" "22 $H5" "23 $H9"; do
      read -r pr head <<< "$item"
      printf '%s\trefs/pull/%s/head\nm%s\trefs/pull/%s/merge\n' "$head" "$pr" "$pr" "$pr"
    done
  }
  refresh_worker_main() { LAST_MAIN=$now; }
  describe() { :; }
  prepare() { mkdir -p "$1"; echo '{"verdict":"accepted"}' > "$1/verdict.json"; }
  worker > "$T/worker.log" 2>&1 || { cat "$T/worker.log"; exit 1; }
  # Only the first four picks are looked up (those that fail the lookup are deferred, #10 passes it). After that the
  # shard goes on without lookups instead of stopping: at least one head that was never looked up is checked. #22
  # was rejected in the history read and is never picked or looked up.
  [[ $(grep -c 'head_sha=' "$T/calls") == 4 ]]
  while IFS=$'\t' read -r pr head; do grep -q "head_sha=$head" "$T/calls"; done < "$BC/deferred.tsv"
  ! grep -q "head_sha=$H5" "$T/calls"
  checked=$(jq -r '.pr' "$BC/verdicts.jsonl" | sort -n | tr '\n' ' ')
  [[ " $checked" == *" 10 "* && " $checked" != *" 22 "* ]]
  unlooked=0
  for pr in $checked; do
    ! grep -q "^$pr	" "$BC/deferred.tsv" || { echo "deferred #$pr was checked" >&2; exit 1; }
    head=$(awk -v m="m$pr" '$1 == m {print $2}' "$BC/meta.tsv")
    grep -q "head_sha=$head" "$T/calls" || unlooked=$(( unlooked + 1 ))
  done
  (( unlooked >= 1 ))
  grep -q "exact-head lookups used up; checking without them" "$T/worker.log"
)
run env CHECKPOINT_ZIP="$T/interrupted.zip"
grep -q "^7	$H6	" "$T/out/rej.tsv"
cmp "$T/control-rej" "$T/out/rej.tsv"
cmp "$T/control-cursor" "$T/out/cursor"
[[ ! -e "$T/out/rejection-gaps.tsv" ]]
echo "batch census: newest-first slices, retries, window splits, listing budgets, always-finish (bootstrap and all-fail) and exact-head recovery after a pagination failure passed."
