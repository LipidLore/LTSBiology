#!/usr/bin/env bash
# .github/merger-redo.tsv (#152117): a head the merger marked as given (done/pr.<n>.<head> and its run marker) whose
# verdict never reached the pull request is stuck for good: a new look at its run, a check re-run included, is a no-op.
# The merger itself releases each listed head once: the real verdict() from merger_loop.sh then gives the verdict
# through the ordinary path, and a head the batch checker answered is listed by the real census for a new check.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
source "$root/tools/merger_order.sh"
source "$root/tools/merger_pick.sh"
eval "$(sed -n '/^verdict() {/,/^}/p' "$root/tools/merger_loop.sh")"
eval "$(grep -m1 '^JQ_RUN=' "$root/tools/merger_loop.sh")"
scratch=$(mktemp -d); trap 'rm -rf "$scratch"' EXIT
ROOT="$scratch/merger"; ORDER_ROWS="$ROOT/review-rows"; ORDER_DIR="$ROOT/tickets"; ORDER_SEQ=0; SPOOL="$ROOT/spool"
mkdir -p "$ROOT/done" "$SPOOL" "$ROOT/base/.github" "$ROOT/base_1/tools" "$ORDER_ROWS" "$ORDER_DIR" "$scratch/bin"
REPO=fixture/repo; START=$(date +%s); NOW=$START; export FIXTURE=$scratch
spool() { local F="$SPOOL/.c.$BASHPID.$(date +%s%N)"; cat > "$F"; [ -s "$F" ] && mv "$F" "${F/\/.c./\/c.}" || rm -f "$F"; }
# GitHub: the completed check-proof runs of a head (check-proof.yml listing by head_sha, filtered by the caller's
# --jq), and the jobs of a green run (its step "Fail unless accepted" passed). FAIL_RUNS: the listing fails.
cat > "$scratch/bin/gh" <<'MOCK'
#!/usr/bin/env bash
[[ $1 == api ]] || exit 9; shift
url=$1; shift; jq=.
while (( $# )); do case $1 in --jq) jq=$2; shift ;; esac; shift; done
echo "$url" >> "$FIXTURE/calls"
case $url in
  *check-proof.yml/runs\?head_sha=*)
    [[ -z ${FAIL_RUNS:-} ]] || exit 1
    sha=${url#*head_sha=}; sha=${sha%%&*}
    jq -c --arg h "$sha" '{workflow_runs: [.[] | select(.head_sha == $h)]}' "$FIXTURE/runs.json" | jq -r "$jq" ;;
  */actions/runs/*/jobs) echo 1 ;;
  *) echo "unexpected API request $url" >&2; exit 1 ;;
esac
MOCK
chmod +x "$scratch/bin/gh"; export PATH="$scratch/bin:$PATH"
# The trusted worker: records what it was asked and gives an acceptance (it would re-lint, apply the duplicate,
# shortest-proof and filed-early rules, and merge).
cat > "$ROOT/base_1/tools/verdict_one.sh" <<'STUB'
echo "$(cat artifact/pr.txt) $HEAD_SHA $RUN_ID.$RUN_ATTEMPT $(jq -r .verdict artifact/verdict.json)" >> "$FIXTURE/verdicts"
echo ACCEPTED
STUB
head_a=$(printf 'a%.0s' {1..40}); head_b=$(printf 'b%.0s' {1..40}); head_c=$(printf 'c%.0s' {1..40})
head_d=$(printf 'd%.0s' {1..40}); head_e=$(printf 'e%.0s' {1..40}); other=$(printf 'f%.0s' {1..40})
url=https://github.com/$REPO/actions/runs
none() { ! compgen -G "$1" > /dev/null; }   # no file matches (a bare "! cmd" never stops a set -e script)
run_json() {  # id head attempt conclusion pr [title]
  printf '{"id":%s,"head_sha":"%s","run_attempt":%s,"html_url":"%s/%s","updated_at":"2026-11-29T12:05:00Z","conclusion":"%s","display_title":"%s"}' \
    "$1" "$2" "$3" "$url" "$1" "$4" "${6:-check-proof #$5}"
}
# #88015 (head A): accepted on 29 Nov and re-run since (attempt 2), both marked given. #88016 (head B): the batch
# checker answered it, no check-proof run. #88017 (head C): a run of another PR on the same head, and a cancelled one.
{ echo '['; run_json 46260000001 "$head_a" 2 success 88015; echo ','; run_json 46260000002 "$head_c" 1 success 77777
  echo ','; run_json 46260000003 "$head_c" 1 cancelled 88017; echo ','; run_json 46260000004 "$head_d" 1 success 88018
  echo ','; run_json 46260000005 "$head_e" 1 success 88019; echo ']'; } > "$scratch/runs.json"
row_a=$(printf '46260000001\t%s\t2\t%s/46260000001\t2026-11-29T12:05:00Z\tsuccess\tcheck-proof #88015' "$head_a" "$url")
touch "$ROOT/done/pr.88015.$head_a" "$ROOT/done/46260000001.1" "$ROOT/done/46260000001.2"
touch "$ROOT/done/pr.88016.$head_b" "$ROOT/done/b88016-${head_b:0:12}.3" "$ROOT/done/pr.88017.$head_c" "$ROOT/done/46260000002.1"
touch "$ROOT/done/pr.88018.$head_d" "$ROOT/done/46260000004.1" "$ROOT/done/pr.88019.$head_e" "$ROOT/done/46260000005.1"
touch "$ROOT/done/pr.88020.$other"
: > "$scratch/calls"; : > "$scratch/verdicts"
dispatch() {  # the dispatcher's path for one spooled row: rank (done markers), then the worker (verdict())
  local ID SHA ATT URL UPD CONC TITLE MODE
  (cd "$ROOT" && : > watch.txt && : > pending.txt && cat "$SPOOL"/c.* > all.tsv 2>/dev/null; rm -f "$SPOOL"/c.*
   rank_merger_queue && cut -f3- next.tsv > "$scratch/ranked")
  while IFS=$'\t' read -r ID SHA ATT URL UPD CONC TITLE MODE; do
    touch "$ROOT/done/$ID.$ATT"
    (cd "$ROOT" && verdict "$ID" "$SHA" "$ATT" "$URL" 1 1 "$CONC" "$TITLE" "${MODE:-}" > /dev/null)
  done < "$scratch/ranked"
}

# 1. The stuck state: the run comes round again (a scan, a check re-run) and nothing happens.
printf '%s\n' "$row_a" | spool; dispatch
[[ ! -s "$scratch/ranked" && ! -s "$scratch/verdicts" ]]
rm -f "$ROOT/done/46260000001.2"; printf '%s\n' "$row_a" | spool; dispatch   # even with no run marker
[[ -s "$scratch/ranked" && ! -s "$scratch/verdicts" ]]                       # the head marker stops the worker
touch "$ROOT/done/46260000001.2"; : > "$scratch/calls"

# 2. Entries that must not act: expired, more than 2 days ahead, malformed, or no control file at all.
control="$ROOT/base/.github/merger-redo.tsv"
release_redo_heads "$NOW" > /dev/null
{ echo "# PRs dropped on 29 Nov"
  echo "88015 $head_a $(( NOW - 1 ))"; echo "88015 $head_a $(( NOW + 3 * 86400 ))"; echo "88015 ${head_a:0:39} $(( NOW + 600 ))"
  echo "88015 $head_a $(( NOW + 600 )) extra"; echo "x88015 $head_a $(( NOW + 600 ))"; } > "$control"
release_redo_heads "$NOW" > /dev/null
[[ ! -s "$scratch/calls" && -e "$ROOT/done/pr.88015.$head_a" ]]; none "$ROOT/done/redo.*"

# 3. A failed listing or a head a worker holds a row for: nothing changes, the entry waits for the next pass.
exp=$(( NOW + 6 * 3600 ))
printf '88015\t%s\t%s\t# 29 Nov, accepted, dropped\n88016 %s %s\n' "$head_a" "$exp" "$head_b" "$exp" > "$control"
printf '9\t%s\t1\tx\ty\tsuccess\tcheck-proof #88016\n' "$head_b" > "$ORDER_ROWS/9.1"
FAIL_RUNS=1 release_redo_heads "$NOW" > /dev/null
[[ $(grep -c 'head_sha=' "$scratch/calls") == 1 && -e "$ROOT/done/pr.88015.$head_a" && -e "$ROOT/done/pr.88016.$head_b" ]]
none "$ROOT/done/redo.*"; [[ -z $(ls "$SPOOL") ]]

# 4. Released: the head marker and the run marker go, the run is queued again and the worker gives the verdict once.
release_redo_heads "$NOW" > "$scratch/out"
grep -q 'redo released 1 head' "$scratch/out"
[[ -e "$ROOT/done/redo.88015.$head_a" && ! -e "$ROOT/done/pr.88015.$head_a" && ! -e "$ROOT/done/46260000001.2" ]]
[[ -e "$ROOT/done/46260000001.1" && -e "$ROOT/done/pr.88016.$head_b" ]]   # an older attempt and the held head stay
[[ $(cat "$SPOOL"/c.*) == "$row_a" ]]
grep -q "#88015 head ${head_a:0:12}: redo (marked given), 1 check-proof run(s) queued again" "$ROOT/vlog.txt"
dispatch
[[ $(cat "$scratch/verdicts") == "88015 $head_a 46260000001.2 accepted" && -e "$ROOT/done/pr.88015.$head_a" ]]
# ... and only once: later passes, the same run found again, and a new runner restoring the saved markers.
: > "$scratch/calls"
release_redo_heads "$NOW" > /dev/null; release_redo_heads "$(( NOW + 60 ))" > /dev/null
[[ ! -s "$scratch/calls" ]]
printf '%s\n' "$row_a" | spool; dispatch
[[ $(wc -l < "$scratch/verdicts") == 1 ]]
ls "$ROOT/done" > "$scratch/done.list"; cp "$scratch/done.list" "$scratch/done.before"
cold="$scratch/cold"; mkdir -p "$cold/done"; (cd "$cold/done" && awk '/^[A-Za-z0-9._-]+$/' "$scratch/done.list" | xargs -r touch --)
(ROOT=$cold; release_redo_heads "$NOW" > /dev/null; [[ -e "$cold/done/pr.88015.$head_a" && -z $(ls "$SPOOL") ]])
[[ ! -s "$scratch/calls" ]]
# A new round (fourth column r<k>) releases the head once more, and once only; any other fourth column is ignored.
printf '88015 %s %s r1x\n' "$head_a" "$exp" >> "$control"; release_redo_heads "$NOW" > /dev/null; [[ ! -s "$scratch/calls" ]]
printf '88015 %s %s r2\n' "$head_a" "$exp" >> "$control"; release_redo_heads "$NOW" > /dev/null
[[ -e "$ROOT/done/redo.88015.$head_a.r2" && ! -e "$ROOT/done/pr.88015.$head_a" ]]
grep -q "#88015 head ${head_a:0:12}: redo r2 (marked given)" "$ROOT/vlog.txt"
dispatch; [[ $(wc -l < "$scratch/verdicts") == 2 && -e "$ROOT/done/pr.88015.$head_a" ]]
: > "$scratch/calls"; release_redo_heads "$NOW" > /dev/null; [[ ! -s "$scratch/calls" ]]

# 5. A head the batch checker answered (no check-proof run): only its head marker goes, its batch marker stays.
rm -f "$ORDER_ROWS/9.1"
release_redo_heads "$NOW" > /dev/null
[[ -e "$ROOT/done/redo.88016.$head_b" && ! -e "$ROOT/done/pr.88016.$head_b" && -e "$ROOT/done/b88016-${head_b:0:12}.3" ]]
[[ -z $(ls "$SPOOL") ]]; grep -q "#88016 head ${head_b:0:12}: redo (marked given), no check-proof run, left to the batch census" "$ROOT/vlog.txt"
# Another PR's run on the same head and a cancelled run are never queued for it; at most REDO_PER_PASS per pass.
printf '88017 %s %s\n88018 %s %s\n88019 %s %s\n' "$head_c" "$exp" "$head_d" "$exp" "$head_e" "$exp" >> "$control"
REDO_PER_PASS=2 release_redo_heads "$NOW" > /dev/null
[[ -e "$ROOT/done/redo.88017.$head_c" && ! -e "$ROOT/done/pr.88017.$head_c" && -e "$ROOT/done/46260000002.1" ]]
[[ -e "$ROOT/done/redo.88018.$head_d" && ! -e "$ROOT/done/46260000004.1" && -e "$ROOT/done/pr.88019.$head_e" ]]
[[ $(cat "$SPOOL"/c.* | cut -f1) == 46260000004 ]]
release_redo_heads "$NOW" > /dev/null; [[ ! -e "$ROOT/done/pr.88019.$head_e" ]]
[[ -e "$ROOT/done/pr.88020.$other" ]]   # an unlisted head is never touched

# 6. The census (tools/batch_census.sh) on the checkpoint before and after: the batch-answered head is listed for a
# new check (recheck.tsv) only once its marker is gone; the head given again by the merger is not.
census() {  # $1 done.list of the checkpoint
  local c="$scratch/census"; rm -rf "$c"; mkdir -p "$c/prior" "$c/bin"
  printf '88016\t%s\t%s\n88015\t%s\t%s\n' "$head_b" "$(( NOW - 86400 ))" "$head_a" "$(( NOW - 86400 ))" > "$c/prior/done.tsv"
  date -u +%FT%TZ > "$c/prior/cursor"; touch "$c/prior/rej.tsv" "$c/prior/verdicts.jsonl"
  (cd "$c/prior" && zip -q "$c/prior.zip" done.tsv rej.tsv verdicts.jsonl cursor)
  cp "$1" "$c/markers"; : > "$c/queue"
  cat > "$c/bin/gh" <<'MOCK'
#!/bin/sh
case "$*" in
  *'artifacts?name=bcensus'*) printf '1\t42\n' ;;
  *'actions/runs/42 '*) echo 42 ;;
  *'artifacts/1/zip') cat "$C/prior.zip" ;;
  *'branches/merger-state '*) printf '%s\t%s\n' 0000000000000000000000000000000000000001 "$SAVED" ;;
  *'contents/done.list?'*) cat "$C/markers" ;;
  *'contents/queue.tsv?'*) cat "$C/queue" ;;
  *'check-proof.yml/runs?'*|*'search/issues?'*) exit 0 ;;
  *) echo "unexpected API request $*" >&2; exit 1 ;;
esac
MOCK
  chmod +x "$c/bin/gh"
  C=$c SAVED=$(date -u -d "@$(( NOW - 600 ))" +%FT%TZ) PATH="$c/bin:$PATH" REPO=$REPO MAX_SHARDS=0 OUT="$c/out" \
    GITHUB_SERVER_URL="file://$c/none" bash "$root/tools/batch_census.sh" > "$c/log" 2>&1 || { cat "$c/log"; return 1; }
  cut -f1,2 "$c/out/recheck.tsv"
}
[[ -z $(census "$scratch/done.before") ]]
ls "$ROOT/done" > "$scratch/done.after"
[[ $(census "$scratch/done.after") == "$(printf '88016\t%s' "$head_b")" ]]
echo 'merger-redo: stuck heads reproduced; each listed head released once, re-verdicted by the ordinary path or left to the census.'
