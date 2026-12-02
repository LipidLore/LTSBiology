#!/usr/bin/env bash
# Census for the batch checker: the first job of .github/workflows/batch-check.yml, before the shards start. It writes
# $OUT (uploaded as the artifact bcensus of the same run, which every shard downloads):
#   done.tsv        heads the batch checker already answered: the newest trusted artifact of every shard (bv-0 ..
#                   bv-<MAX_SHARDS - 1>, whatever the shard count was) and the previous census
#   reviewed.tsv    exact PR and head pairs already disposed of by the trusted merger in this snapshot
#   green-queue.tsv  checkpoint time, then PR/head pairs with individual green checks waiting for the merger
#   rej.tsv         heads check-proof.yml already answered (runs concluded "failure" or "success":
#                   the merger gives those itself): the previous census plus the runs created
#                   since its cursor minus 6 hours (a run can finish hours after it was created); the first census
#                   reads them all, in 6-hour slices (GitHub lists at most 1,000 runs per query)
#                   Newly seen runs count only if their verdict can still reach the pull request (see REJ_FROM).
#   verdicts.jsonl  the batch verdicts of the last 3 hours, which the shards publish again (so a merger that was away
#                   finds them even though this run's artifacts replace the previous run's)
#   cursor          the last covered scan boundary
#   rejection-gaps.tsv  unreadable intervals (status, start, end). When present, the positive history is stored
#                   in rej-partial.tsv so workers that require a complete rej.tsv cannot use it.
# Only artifacts of runs of this workflow on main started by a schedule, a dispatch or a push are read: an artifact of
# the same name uploaded by a pull request's run is ignored. A check-proof run counts by its title and head together:
# a run can only say something about the head it ran on. Nothing here can make a head be accepted: at worst a forged
# entry makes the batch checker skip a head, which check-proof (or a new push) still answers.
# API: ~2 calls per shard artifact, 1 per trusted run, then paginated check-proof windows. Needs GH_TOKEN, REPO, OUT.
set -uo pipefail
OUT="${OUT:?}"; MAX_SHARDS="${MAX_SHARDS:-16}"; mkdir -p "$OUT" "$OUT/tmp"
T="$OUT/tmp"; : > "$T/done.tsv"; : > "$T/rej.tsv"; : > "$T/verdicts.jsonl"
: > "$T/runs.tsv"; : > "$T/rejection-gaps.tsv"
rm -f "$OUT/cursor" "$OUT/rej.tsv" "$OUT/rej-partial.tsv" "$OUT/rejection-gaps.tsv"
declare -A TRUSTED=()
trusted() {  # $1 run id: a run of batch-check.yml on main, not from a pull request
  if [ -z "${TRUSTED[$1]:-}" ]; then
    local OK; OK=$(timeout 30 gh api "repos/$REPO/actions/runs/$1" --jq 'select(.path == ".github/workflows/batch-check.yml" and .head_branch == "main" and (.event == "schedule" or .event == "workflow_dispatch" or .event == "push") and .repository.full_name == .head_repository.full_name) | .id' 2>/dev/null || true)
    if [ "$OK" = "$1" ]; then TRUSTED[$1]=1; else TRUSTED[$1]=0; fi
  fi
  [ "${TRUSTED[$1]}" = 1 ]
}
# Artifact reads share one time budget (GitHub answered 502 to most calls on 30 Nov): a listing that keeps failing,
# or one asked for after the budget, is skipped with a warning instead of failing the census, which would stop every
# shard. A skipped shard artifact only means some heads it answered may be checked again.
ARTIFACT_DEADLINE=$(( $(date -u +%s) + ${CENSUS_ARTIFACT_BUDGET:-300} ))
newest() {  # $1 artifact name, $2 directory: unpack its newest trusted copy there; fails when there is none
  local A AID RID TRY
  for TRY in 1 2 3; do
    if (( $(date -u +%s) >= ARTIFACT_DEADLINE )); then
      echo "census: warning: artifact budget spent, $1 not read" >&2; return 1
    fi
    A=$(timeout 30 gh api "repos/$REPO/actions/artifacts?name=$1&per_page=10" --jq '.artifacts[] | select(.expired | not) | [.id, .workflow_run.id] | @tsv') && break
    if (( TRY == 3 )); then echo "census: warning: cannot list artifacts named $1, skipped" >&2; return 1; fi
    sleep $(( ${CENSUS_RETRY_PAUSE:-10} * TRY ))
  done
  while IFS=$'\t' read -r AID RID; do
    if [[ ${EARLY_SEED:-0} == 1 && $RID == "${GITHUB_RUN_ID:-}" ]]; then continue; fi
    [ -n "$AID" ] && trusted "$RID" || continue
    rm -rf "$2"; mkdir -p "$2"
    timeout 120 gh api "repos/$REPO/actions/artifacts/$AID/zip" > "$2/a.zip" && (cd "$2" && unzip -o -q a.zip) && { echo "$1: run $RID"; return 0; }
  done <<< "$A"
  return 1
}
if [[ ${1:-} == --early-seed ]]; then
  EARLY_SEED=1
  newest bcensus "$OUT/census" && newest bv-0 "$OUT/shard" &&
    [[ -f "$OUT/census/done.tsv" && -f "$OUT/shard/done.tsv" &&
       ( -f "$OUT/census/rej.tsv" || -f "$OUT/census/rej-partial.tsv" ) ]]
  exit $?
fi
CURSOR=0
declare -A PREVIOUS_GAP=()
iso() { date -u -d "@$1" +%FT%TZ; }
read_rejection_checkpoint() {
  local stamp epoch history="$T/prev/rej.tsv" status from to extra
  stamp=$(cat "$T/prev/cursor" 2>/dev/null) && [[ "$stamp" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] &&
    epoch=$(date -u -d "$stamp" +%s 2>/dev/null) && (( epoch > 0 && epoch <= $(date -u +%s) )) || return 1
  if [[ -f "$T/prev/rejection-gaps.tsv" ]]; then
    [[ -s "$T/prev/rejection-gaps.tsv" ]] || return 1
    history="$T/prev/rej-partial.tsv"
    while IFS=$'\t' read -r status from to extra; do
      [[ ( "$status" == failure || "$status" == success ) && "$from" =~ ^[1-9][0-9]{0,9}$ &&
         "$to" =~ ^[1-9][0-9]{0,9}$ && -z "$extra" ]] &&
        (( from < to && to <= $(date -u +%s) )) && [[ -z "${PREVIOUS_GAP[$status]:-}" ]] || return 1
      PREVIOUS_GAP[$status]=$from
    done < "$T/prev/rejection-gaps.tsv"
  fi
  cat "$history" > "$T/rej.tsv" || return 1
  CURSOR=$epoch
}
if newest bcensus "$T/prev"; then
  cat "$T/prev/done.tsv" >> "$T/done.tsv" 2>/dev/null
  cat "$T/prev/verdicts.jsonl" >> "$T/verdicts.jsonl" 2>/dev/null
  if ! read_rejection_checkpoint; then
    echo "census: unusable rejection checkpoint; scanning from the start" >&2
    PREVIOUS_GAP=()
    : > "$T/rej.tsv"
  fi
fi
: > "$OUT/routes.tsv"
for K in $(seq 0 $(( MAX_SHARDS - 1 ))); do
  if newest "bv-$K" "$T/s$K"; then
    cat "$T/s$K/done.tsv" >> "$T/done.tsv" 2>/dev/null; cat "$T/s$K/verdicts.jsonl" >> "$T/verdicts.jsonl" 2>/dev/null
    if [[ -s "$T/s$K/routes.tsv" ]]; then cat "$T/s$K/routes.tsv" >> "$OUT/routes.tsv"; fi
  fi
done
DISCOVERY_PID=""
if (( ${CENSUS_DISCOVERY_BUDGET:-0} > 0 )); then
  OLD_DISCOVERY="$T/prev/discovery.tsv"
  [[ -f "$OLD_DISCOVERY" ]] || OLD_DISCOVERY=/dev/null
  : > "$T/discovery.tsv"
  # Pull requests with no merge ref are described from their heads first (batch_check.sh discover_heads, its own
  # budget on top), each head once: heads.tsv carries the answers to the next census.
  HEAD_CACHE="$T/prev/heads.tsv"
  [[ -f "$HEAD_CACHE" ]] || HEAD_CACHE=/dev/null
  : > "$T/heads.tsv"; : > "$T/head-routes.tsv"
  WS="$GITHUB_WORKSPACE" BC="$T/discovery" HEAD_CACHE="$HEAD_CACHE" HEAD_CACHE_OUT="$T/heads.tsv" \
    HEAD_ROUTES_OUT="$T/head-routes.tsv" HEAD_BUDGET="${CENSUS_HEAD_BUDGET:-300}" \
    timeout -k 5 $(( CENSUS_DISCOVERY_BUDGET + ${CENSUS_HEAD_BUDGET:-300} )) \
    bash "$GITHUB_WORKSPACE/tools/batch_check.sh" discover \
    "$OUT/routes.tsv" "$T/done.tsv" "$OLD_DISCOVERY" "$T/discovery.tsv" &
  DISCOVERY_PID=$!
fi
# check-proof rejections, from the cursor minus 6 hours (the first time: from the start, in 6-hour slices). GitHub
# lists at most 1,000 runs per query and check-proof rejects ~700 heads an hour (30 Nov), so a 6-hour slice dropped
# three rejections in four, which the shards then checked again: 15-minute slices after the first census.
NOW=$(date -u +%s)
FROM=$(( CURSOR - 21600 )); SLICE=900
if (( CURSOR == 0 )); then FROM=$(date -u -d '2026-11-24T18:00:00Z' +%s); SLICE=21600; fi
# Commit a slice only after all pages arrive. The newest windows are read first (they hold the heads the shards are
# about to pick); a window that cannot be read is skipped with a warning and the scan goes on to older ones. Each
# listing has a time budget (failure: CENSUS_LIST_BUDGET, success: CENSUS_SUCCESS_BUDGET seconds) well inside the
# 20-minute job: on 30 Nov, under 502s, the census used all 20 minutes and was cancelled, and with it every shard.
# Within CENSUS_SPLIT_BUDGET seconds a failing request is retried and its window split (15 minutes, then 5, then 1);
# after that a failing window is skipped at once, without retries. Everything not read is saved as one gap per status
# (rejection-gaps.tsv: status, oldest unread second, end of the newest unread window); the next census replays it.
COVERED_THROUGH=$NOW
read_slice() {
  local TRY TRIES=3
  (( $(date -u +%s) - LIST_T0 > ${CENSUS_SPLIT_BUDGET:-240} )) && TRIES=1
  for (( TRY = 1; TRY <= TRIES; TRY++ )); do
    (( $(date -u +%s) < LIST_DEADLINE )) || return 1
    if timeout 30 gh api --paginate "repos/$REPO/actions/workflows/check-proof.yml/runs?status=$1&per_page=100&created=$(iso "$2")..$(iso "$3")" \
        --jq '.workflow_runs[] | [.display_title, .head_sha, .created_at] | @tsv' > "$T/slice.tsv"; then
      (( $(wc -l < "$T/slice.tsv") < 1000 )) || return 1
      cat "$T/slice.tsv" >> "$T/runs.tsv"
      return $?
    fi
    (( TRY < TRIES )) && sleep $(( ${CENSUS_RETRY_PAUSE:-10} * TRY ))
  done
  return 1
}
read_range() {  # on failure GAP_AT is the oldest second of $2..$3 not read (the parts before it were)
  local A SIZE=$(( $3 - $2 )) PART
  read_slice "$1" "$2" "$3" && return 0
  if (( SIZE > 900 )); then PART=900; elif (( SIZE > 300 )); then PART=300; elif (( SIZE > 60 )); then PART=60; else PART=0; fi
  if (( PART == 0 || $(date -u +%s) - LIST_T0 > ${CENSUS_SPLIT_BUDGET:-240} || $(date -u +%s) >= LIST_DEADLINE )); then
    GAP_AT=$2
    return 1
  fi
  echo "census: runs ($1) from $(iso "$2") failed, read in ${PART}-second parts" >&2
  for (( A = $2; A < $3; A += PART )); do
    read_range "$1" "$A" $(( A + PART < $3 ? A + PART : $3 )) || return 1
  done
}
list_check_runs() {  # $1 status, $2 from, $3 time budget in seconds
  local A B GAP_AT start=${PREVIOUS_GAP[$1]:-$2} gap_lo=0 gap_hi=0
  # Keep the normal overlap for late completions, even when an older gap needs replay.
  (( start < $2 )) || start=$2
  LIST_T0=$(date -u +%s); LIST_DEADLINE=$(( LIST_T0 + $3 ))
  for (( B = NOW; B > start; B = A )); do
    A=$(( B - SLICE > start ? B - SLICE : start ))
    if (( $(date -u +%s) >= LIST_DEADLINE )); then
      (( gap_hi )) || gap_hi=$B
      gap_lo=$start
      echo "census: warning: $1 listing budget spent; runs from $(iso "$start") to $(iso "$B") not read (asked for again by the next census)" >&2
      break
    fi
    if ! read_range "$1" "$A" "$B"; then
      (( gap_hi )) || gap_hi=$B
      gap_lo=$GAP_AT
      echo "census: warning: $1 runs from $(iso "$GAP_AT") to $(iso "$B") unreadable, skipped (asked for again by the next census)" >&2
    fi
  done
  (( gap_hi )) || return 0
  printf '%s\t%s\t%s\n' "$1" "$gap_lo" "$gap_hi" >> "$T/rejection-gaps.tsv"
  (( gap_lo >= COVERED_THROUGH )) || COVERED_THROUGH=$gap_lo
  echo "census: $1 history incomplete between $(iso "$gap_lo") and $(iso "$gap_hi"); will replay" >&2
  return 1
}
if ! list_check_runs failure "$FROM" "${CENSUS_LIST_BUDGET:-480}" && (( CURSOR == 0 )); then
  # No cursor is saved (below), so the next census starts from the beginning again; the shards run meanwhile on
  # what could be read, as during any other gap.
  echo "census: warning: bootstrap incomplete; the next census starts over" >&2
fi
# Heads check-proof accepted are not checked again either: their green run goes to the merger like any other
# (tools/verdict_one.sh), and the shards' capacity goes to heads with no verdict at all (a run that never started,
# was left at action_required, or failed on our side). A green run is a few minutes old when it finishes, so one
# hour back from the cursor suffices; they join rej.tsv, the census's list of heads check-proof already answered.
if (( CURSOR > 0 )); then list_check_runs success $(( CURSOR - 3600 )) "${CENSUS_SUCCESS_BUDGET:-180}" || true; fi
REJECTION_FILE=rej.tsv
if [[ -s "$T/rejection-gaps.tsv" ]]; then REJECTION_FILE=rej-partial.tsv; fi
# The repository moved to lefttosolve2 on 28 Nov 2026 at 08:22 UTC and the artifacts of earlier check-proof runs did
# not come along: the merger cannot read those verdicts, so a rejection from before the move never reached its pull
# request (956 open PRs from 02:00-03:30 alone had no comment). Rejections from runs created before REJ_FROM are not
# skipped any more: the batch checker checks those heads again and its verdict goes out like any other. Pull requests
# that already carry a comment (a verdict was reported) stay skipped. Search API: its own budget, ~1 call per 100.
REJ_FROM="${REJ_FROM:-2026-11-28T08:30:00Z}"
: > "$T/commented.txt"
for PAGE in $(seq 1 10); do
  timeout 30 gh api "search/issues?q=repo:$REPO+is:pr+is:open+comments:%3E0&per_page=100&page=$PAGE" --jq '.items[].number' >> "$T/commented.txt" 2>/dev/null || break
  [ "$(wc -l < "$T/commented.txt")" -lt $(( PAGE * 100 )) ] && break
done
# Run IDs are provisional. Only a PR + full head disposition can suppress a
# redundant batch check. A failed read leaves the ordinary census in force.
STATE_SHA=""
CHECKPOINT_SAVED=0
recent_checkpoint() {
  local age=$(( $(date -u +%s) - CHECKPOINT_SAVED ))
  (( age >= 0 && age < 1200 ))
}
read_api_checkpoint() {
  local snap stamp
  snap=$(timeout 30 gh api "repos/$REPO/branches/merger-state" --jq '[.commit.sha, .commit.commit.committer.date] | @tsv' 2>/dev/null) || return 1
  IFS=$'\t' read -r STATE_SHA stamp <<< "$snap"
  [[ "$STATE_SHA" =~ ^[0-9a-f]{40}$ ]] || { STATE_SHA=""; return 1; }
  timeout 60 gh api -H 'Accept: application/vnd.github.raw+json' "repos/$REPO/contents/done.list?ref=$STATE_SHA" > "$T/done.tmp" &&
    mv "$T/done.tmp" "$T/merger-done" || return 1
  CHECKPOINT_SAVED=$(date -u -d "$stamp" +%s 2>/dev/null) || CHECKPOINT_SAVED=0
  if recent_checkpoint; then
    timeout 60 gh api -H 'Accept: application/vnd.github.raw+json' "repos/$REPO/contents/queue.tsv?ref=$STATE_SHA" > "$T/queue.tmp" &&
      mv "$T/queue.tmp" "$T/merger-queue" || return 1
  fi
}
read_git_checkpoint() {
  # Read the same commit if the branch API supplied it. If the branch lookup
  # failed, the named ref in this single fetch pins both files and their age.
  local store="$T/checkpoint.git" revision
  git init -q --bare "$store" &&
    GIT_TERMINAL_PROMPT=0 timeout 30 git -C "$store" fetch -q --no-tags --depth=1 \
      "${GITHUB_SERVER_URL:-https://github.com}/$REPO.git" "${STATE_SHA:-refs/heads/merger-state}" || return 1
  revision=$(git -C "$store" rev-parse --verify 'FETCH_HEAD^{commit}') || return 1
  [[ -z "$STATE_SHA" || "$STATE_SHA" == "$revision" ]] || return 1
  git -C "$store" cat-file blob "$revision:done.list" > "$T/done.tmp" &&
    mv "$T/done.tmp" "$T/merger-done" || return 1
  CHECKPOINT_SAVED=$(git -C "$store" show -s --format=%ct "$revision") || CHECKPOINT_SAVED=0
  if recent_checkpoint; then
    git -C "$store" cat-file blob "$revision:queue.tsv" > "$T/queue.tmp" &&
      mv "$T/queue.tmp" "$T/merger-queue" || return 1
  fi
  echo "census: read merger checkpoint $revision through git"
}
rm -f "$T/merger-done" "$T/merger-queue"
read_api_checkpoint || read_git_checkpoint || true
if [[ -f "$T/merger-done" ]]; then
  LC_ALL=C sed -nE 's/^pr\.([0-9]+)\.([0-9a-f]{40})$/\1\t\2/p' "$T/merger-done" > "$OUT/reviewed.tsv"
else
  : > "$OUT/reviewed.tsv"
fi
: > "$OUT/green-queue.tsv"
export REJ_FROM
CHECKPOINT_TIME="${CHECKPOINT_SAVED:-0}" python3 -I - "$T" "$OUT" "$REJECTION_FILE" <<'PY' || exit 1
import json, os, re, sys, time
t, out = sys.argv[1], sys.argv[2]
done = {}
for line in open(os.path.join(t, "done.tsv")):
    p = line.rstrip("\n").split("\t")
    if len(p) >= 3 and p[0].isdigit() and re.fullmatch(r"[0-9a-f]{40}", p[1]):
        key = (p[0], p[1])
        # Each shard inherits the last census. A later shard can contain an older copy.
        if p[2].isdigit() and int(p[2]) > int(done.get(key, "0")):
            done[key] = p[2]
        elif key not in done:
            done[key] = "0"
with open(os.path.join(out, "recheck.tsv"), "w") as recovery:
    if os.path.exists(os.path.join(t, "merger-queue")):
        markers = set(open(os.path.join(t, "merger-done")).read().splitlines())
        # An ambiguous queue title is enough reason to leave this head alone.
        queued = set()
        green = set()
        for line in open(os.path.join(t, "merger-queue")):
            fields = line.rstrip("\n").split("\t")
            if len(fields) < 7:
                continue
            run, head, attempt, url, _, conclusion, title = fields[:7]
            queued.add(head)
            pr = re.fullmatch(r"check-proof #([1-9][0-9]*)", title)
            if (pr and conclusion == "success" and re.fullmatch(r"[1-9][0-9]*", run)
                    and re.fullmatch(r"[1-9][0-9]*", attempt) and re.fullmatch(r"[0-9a-f]{40}", head)
                    and url == f"https://github.com/{os.environ['REPO']}/actions/runs/{run}"):
                green.add((pr[1], head))
        with open(os.path.join(out, "green-queue.tsv"), "w") as hints:
            hints.write(os.environ["CHECKPOINT_TIME"] + "\n")
            hints.writelines(f"{pr}\t{head}\n" for pr, head in sorted(green))
        for (pr, head), when in done.items():
            if (0 < int(when) < time.time() - 6 * 3600 and head not in queued
                    and f"b{pr}-{head[:12]}.3" in markers and f"pr.{pr}.{head}" not in markers):
                recovery.write(f"{pr}\t{head}\t{when}\n")
rej_from = os.environ.get("REJ_FROM", "")
commented = set(open(os.path.join(t, "commented.txt")).read().split()) if os.path.exists(os.path.join(t, "commented.txt")) else set()
rej = {}
for line in open(os.path.join(t, "rej.tsv")):
    p = line.split()
    # Prior census rows are positive evidence and do not depend on today's comment search.
    if len(p) >= 2 and p[0].isdigit() and re.fullmatch(r"[0-9a-f]{40}", p[1]):
        rej[(p[0], p[1])] = p[2] if len(p) >= 3 else ""
if os.path.exists(os.path.join(t, "runs.tsv")):
    for line in open(os.path.join(t, "runs.tsv")):
        p = line.rstrip("\n").split("\t")
        m = re.fullmatch(r"check-proof #(\d+)", p[0]) if len(p) >= 3 else None
        if m and re.fullmatch(r"[0-9a-f]{40}", p[1]):
            if p[2] >= rej_from or m.group(1) in commented:
                key = (m.group(1), p[1])
                rej[key] = max(rej.get(key, ""), p[2])
seen, lines, now = set(), [], time.time()
for line in open(os.path.join(t, "verdicts.jsonl"), encoding="utf-8"):
    try:
        d = json.loads(line)
    except Exception:
        continue
    k = (d.get("pr"), d.get("head"))
    if k not in seen and now - d.get("t", 0) <= 10800:
        seen.add(k); lines.append(json.dumps(d, ensure_ascii=False) + "\n")
with open(os.path.join(out, "done.tsv"), "w") as f:
    f.writelines("%s\t%s\t%s\n" % (a, b, c) for (a, b), c in done.items())
with open(os.path.join(out, sys.argv[3]), "w") as f:
    f.writelines("%s\t%s\t%s\n" % (a, b, c) for (a, b), c in sorted(rej.items()))
open(os.path.join(out, "verdicts.jsonl"), "w", encoding="utf-8").writelines(lines)
print("census: %d heads answered by the batch checker, %d rejected by check-proof, %d recent verdicts" % (len(done), len(rej), len(lines)))
PY
# A gap in the overlap does not erase previous progress, but it must survive
# independently of that watermark until the missing interval can be read.
# An incomplete first census saves no cursor: the next one starts from the beginning instead of replaying days.
if (( CURSOR > 0 )) || [[ ! -s "$T/rejection-gaps.tsv" ]]; then
  iso "$(( CURSOR > COVERED_THROUGH ? CURSOR : COVERED_THROUGH ))" > "$OUT/cursor" || exit 1
fi
if [[ "$REJECTION_FILE" == rej-partial.tsv ]]; then
  mv "$T/rejection-gaps.tsv" "$OUT/rejection-gaps.tsv" || exit 1
fi
if [[ -n "$DISCOVERY_PID" ]]; then
  kill -TERM "$DISCOVERY_PID" 2>/dev/null || true
  wait "$DISCOVERY_PID" 2>/dev/null || true
  mv "$T/discovery.tsv" "$OUT/discovery.tsv" || exit 1
  echo "census: $(wc -l < "$OUT/discovery.tsv") shared exact routes"
  mv "$T/heads.tsv" "$OUT/heads.tsv" && mv "$T/head-routes.tsv" "$OUT/head-routes.tsv" || exit 1
  echo "census: $(wc -l < "$OUT/head-routes.tsv") pull requests with no merge ref described from their heads"
fi
rm -rf "$T"
