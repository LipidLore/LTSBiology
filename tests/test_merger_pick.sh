#!/usr/bin/env bash
# Focused regression checks using the production selector and checkpoint representation.
set -eu -o pipefail
source "$(dirname "$0")/../tools/merger_pick.sh"
SLOTS=3
SHA_A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
SHA_B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
row() { printf '%s\t%s\t1\turl\t2026-11-28\t%s\t%s\t%s' "$1" "$2" "$3" "$4" "${5:-}"; }
check=$(row 1101 "$SHA_A" success 'check-proof #10')
batch=$(row b10-aaaaaaaaaaaa "$SHA_A" success 'batch #10' batch)
revised=$(row 1102 "$SHA_B" success 'check-proof #10')
other=$(row 1111 "$SHA_A" success 'check-proof #11')
bad=$(row 1103 "$SHA_A" failure 'check-proof #10')
retry=$(row 1104 "$SHA_A" success 'check-proof #10' remerge)
legacy=$(row 1105 "$SHA_A" success 'legacy title')
wrong_batch=$(row b10-bbbbbbbbbbbb "$SHA_A" success 'batch #10' batch)
unknown=$(row 1107 "$SHA_A" success 'check-proof #10' unknown)

# A partially written sort must consume neither the current queue nor the
# captured spool. The next successful pass uses the same ordering and markers.
(
  ROOT=$(mktemp -d); trap 'rm -rf -- "$ROOT"' EXIT
  cd "$ROOT"; mkdir done spool
  printf '%s\n' "$ROOT/spool/c.new" > spool.list; touch spool/c.new
  # The higher run ID checks head B. The PR can already be back on A.
  # Only the older, exact-head duplicate can receive a completion marker.
  duplicate=$(row 1099 "$SHA_A" success 'check-proof #10')
  printf '1\t10\t%s\n' "$check" "$batch" "$revised" "$duplicate" > next.tsv
  printf '0\t12\t%s\n' "$bad" >> next.tsv
  QL=("$other" "$check"); QI=1; DROPPED=0
  sort() {
    if [[ ${!#} == "$fault" ]]; then head -n 1 "$fault"; return 1; fi
    command sort "$@"
  }
  cut() {
    if [[ $fault == cut ]]; then head -n 1; return 1; fi
    command cut "$@"
  }
  for fault in next.tsv next_u.tsv cut; do
    if load_sorted_merger_queue; then exit 1; fi
    [[ $QI == 1 && ${#QL[@]} == 2 && ${QL[0]} == "$other" && ${QL[1]} == "$check" ]]
    [[ -e spool/c.new && ! -e done/1099.1 && ! -e done/1101.1 && $DROPPED == 0 ]]
  done
  fault=none
  load_sorted_merger_queue
  [[ $QI == 0 && ${#QL[@]} == 4 && ${QL[0]} == "$bad" && ${QL[1]} == "$batch" && ${QL[2]} == "$check" && ${QL[3]} == "$revised" ]]
  [[ ! -e spool/c.new && -e done/1099.1 && ! -e done/1101.1 && $DROPPED == 1 ]]
  : > next.tsv; touch spool/c.new
  load_sorted_merger_queue
  [[ $QI == 0 && ${#QL[@]} == 0 && ! -e spool/c.new ]]
)

expect() {
  pick_merger_row || { echo 'no eligible row' >&2; exit 1; }
  [[ ${QL[QI]} == "$1" && $PICKED_HEAD == "$2" ]] || { echo "wrong dispatch: ${QL[QI]}" >&2; exit 1; }
  QI=$((QI+1))
}
checkpoint() { printf '%s\n' "${QL[@]:$QI}"; }

# Two checkers for the same revision, then a newer revision and another PR with the same SHA.
QL=("$check" "$batch" "$revised" "$other"); QI=0; SLOT_HEADS=("")
expect "$check" "10.$SHA_A"; SLOT_HEADS[1]=$PICKED_HEAD
expect "$revised" "10.$SHA_B"; SLOT_HEADS[2]=$PICKED_HEAD
expect "$other" "11.$SHA_A"
[[ $(checkpoint) == "$batch" ]]
if pick_merger_row; then exit 1; fi
[[ $(checkpoint) == "$batch" ]]
# A failed worker makes its backup eligible through the original verdict path.
unset 'SLOT_HEADS[1]'
expect "$batch" "10.$SHA_A"

# A handover leaves both deferred rows in filing order with all metadata intact.
QL=("$batch" "$other" "$revised"); QI=0; SLOT_HEADS=("" "10.$SHA_A" "11.$SHA_A")
expect "$revised" "10.$SHA_B"
saved=$(checkpoint)
[[ $saved == "$(printf '%s\n' "$batch" "$other")" ]]
QL=(); while IFS= read -r line; do QL+=("$line"); done <<< "$saved"
QI=0; SLOT_HEADS=("")
expect "$batch" "10.$SHA_A"; expect "$other" "11.$SHA_A"

# Failures, explicit retries, legacy or malformed metadata keep their original dispatch order.
QL=("$batch" "$bad" "$retry" "$legacy" "$wrong_batch" "$unknown"); QI=0; SLOT_HEADS=("" "10.$SHA_A")
for item in "$bad" "$retry" "$legacy" "$wrong_batch" "$unknown"; do expect "$item" ""; done
[[ $(checkpoint) == "$batch" ]]
echo 'Passed merger queue selection, fallback and checkpoint checks.'

# A standalone trial coalesces only concurrent green reviews for the same
# revision. Expiry or a failed worker restores ordinary dispatch of the backup.
(
  ROOT=$(mktemp -d); trap 'rm -rf -- "$ROOT"' EXIT
  mkdir -p "$ROOT/base/.github"
  control="$ROOT/base/.github/merger-coalesce-reviews"
  OMA_ORDER_MODE=off; NOW=1900000000
  review_coalescing_mode; [[ $COALESCE_REVIEWS == 0 ]]
  echo 'use 1900000030 extra' > "$control"
  review_coalescing_mode; [[ $COALESCE_REVIEWS == 0 ]]
  echo 'use 1900000030' > "$control"
  review_coalescing_mode; [[ $COALESCE_REVIEWS == 1 ]]
  QL=("$check" "$batch" "$bad" "$other"); QI=0; SLOT_HEADS=()
  expect "$check" "10.$SHA_A"; SLOT_HEADS[1]=$PICKED_HEAD
  expect "$bad" ""; expect "$other" "11.$SHA_A"
  [[ $(checkpoint) == "$batch" ]]
  if pick_merger_row; then exit 1; fi
  unset 'SLOT_HEADS[1]'
  expect "$batch" "10.$SHA_A"
  NOW=1900000030
  review_coalescing_mode; [[ $COALESCE_REVIEWS == 0 ]]
  QL=("$batch"); QI=0; SLOT_HEADS=("10.$SHA_A")
  expect "$batch" ""
)

# A diagnosed negative remains byte-for-byte checkpointable. Only an
# independent terminal receipt for that PR and full SHA releases its old run.
(
  ROOT=$(mktemp -d); trap 'rm -rf -- "$ROOT"' EXIT
  loop=$(cd "$(dirname "$0")/../tools" && pwd)/merger_loop.sh
  cd "$ROOT"; mkdir -p base/.github done
  REPO=fixture/repo; SLOT_HEADS=()
  failure=$(printf 'b10-%.12s\t%s\t3\thttps://github.com/%s/actions/runs/900#pr-10-%.12s\tdate\tfailure\tbatch #10\tbatch' "$SHA_A" "$SHA_A" "$REPO" "$SHA_A")
  newer=${failure/900#/901#}
  for mode in use off; do
    OMA_ORDER_MODE=$mode
    printf '%s\n' "$failure" "$check" "${failure/fixture\/repo/other\/repo}" "$batch" > base/.github/merger-held-batch.tsv
    load_held_batch_rows
    [[ ${#HELD_BATCH_ROWS[@]} == 1 ]]
    QL=("$failure" "$check" "$newer" "$other"); QI=0
    pick_merger_row
    [[ ${QL[QI]} == "$check" && $PICKED_SETTLED == 0 ]]
    QI=$((QI + 1)); pick_merger_row
    [[ ${QL[QI]} == "$newer" && $PICKED_SETTLED == 0 ]]
    QI=$((QI + 1)); pick_merger_row
    [[ ${QL[QI]} == "$other" ]]
    QI=$((QI + 1)); [[ $(checkpoint) == "$failure" && ! -e done/b10-aaaaaaaaaaaa.3 ]]
    touch "done/pr.10.$SHA_B" "done/pr.11.$SHA_A"
    if pick_merger_row; then exit 1; fi
    saved=$(checkpoint); QL=("$saved"); QI=0; load_held_batch_rows
    if pick_merger_row; then exit 1; fi
    touch "done/pr.10.$SHA_A"
    pick_merger_row
    [[ ${QL[QI]} == "$failure" && $PICKED_SETTLED == 1 ]]
    # The dispatcher's settled branch only retires this exact run.
    ID=b10-aaaaaaaaaaaa; ATT=3
    sed -n '/^    if (( PICKED_SETTLED )); then/,/^    fi$/p' "$loop" > settled.sh
    for _attempt in 1; do source settled.sh; exit 1; done
    [[ -f done/b10-aaaaaaaaaaaa.3 && $(wc -l <<< "$(ls done)") -eq 4 ]]
    rm -f done/*
  done
  QL=("$failure"); QI=0
  rm base/.github/merger-held-batch.tsv; load_held_batch_rows
  pick_merger_row
    [[ ${QL[QI]} == "$failure" && $PICKED_SETTLED == 0 ]]
)

# Compare the rank input to the unchanged sorts, including durable effects of
# rows handled by the ordinary reader after a partial or unavailable fast read.
(
  set -e
  pick_root=$(cd "$(dirname "$0")/.." && pwd)
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  cd "$work"; ROOT=$PWD; NOW=1700000000
  mkdir -p base/.github base/tools done
  cp "$pick_root/tools/merger_rank.py" base/tools
  control=base/.github/merger-queue-rank
  compare_ranks() {
    rm -f "$control"
    rank_merger_queue
    cp next.tsv reference
    cp watch.txt reference-watch
    ls done > reference-done
    rm -rf done; cp -R original-done done; : > watch.txt
    echo 'use 4102444800' > "$control"
    rank_merger_queue
    cmp next.tsv reference
    cmp watch.txt reference-watch
    ls done | cmp - reference-done
  }
  : > pending.txt; : > watch.txt
  touch done/100.1
  cp -R done original-done
  printf '%s\n' "$check" "$batch" "$bad" "$wrong_batch" "$unknown" > all.tsv
  echo 'use 4102444800' > "$control"
  rank_ordinary_review_rows
  compare_ranks
  printf '104\t%s\t1\turl\twhen\taction_required\told title\n' "$SHA_B" >> all.tsv
  compare_ranks
  [[ -f done/104.1 ]]
  echo "$SHA_A" > pending.txt
  rm -rf done; cp -R original-done done; : > watch.txt
  compare_ranks
  if rank_ordinary_review_rows; then exit 1; fi
  : > pending.txt
  echo 'use 1000000000' > "$control"
  if rank_ordinary_review_rows; then exit 1; fi
)

# Run the actual verdict worker and dispatcher together. A stale run retires
# before fetching the diff. The same PR head can then get an ordinary verdict.
(
  repo=$(cd "$(dirname "$0")/.." && pwd)
  ROOT=$(mktemp -d); trap 'rm -rf -- "$ROOT"' EXIT
  export ROOT REPO=fixture/repository
  cd "$ROOT"; mkdir -p base_1/tools base_1/data done remerge batch/b7-example
  cp "$repo/tools/verdict_one.sh" "$repo/tools/gh_get.sh" base_1/tools/
  export GH_GET_PAUSE=0
  printf '{"problems":[]}\n' > base_1/data/catalog.json
  echo 7 > batch/b7-example/pr.txt
  printf '{"verdict":"rejected","reason":"invalid proof"}\n' > batch/b7-example/verdict.json
  sed -n '/^verdict() {/,/^}/p' "$repo/tools/merger_loop.sh" > worker.sh
  source worker.sh
  gh() {
    printf '%s\n' "$*" >> "$ROOT/api-calls"
    case "$*" in
      'api repos/fixture/repository/pulls/7') cat "$ROOT/pr.json" ;;
      'api repos/fixture/repository/pulls/7/files') echo '[{"filename":"proofs/example.lean","status":"added"}]' ;;
      *) return 1 ;;
    esac
  }
  export -f gh
  touch done/b7-example.3
  printf '{"state":"open","base":{"ref":"main"},"head":{"sha":"%s"}}\n' "$SHA_B" > pr.json
  (set +e; verdict b7-example "$SHA_A" 3 url 0 1 failure 'batch #7' batch)
  [[ $(cat api-calls) == 'api repos/fixture/repository/pulls/7' ]]
  [[ -e done/b7-example.3 && ! -e done/pr.7.$SHA_A && ! -e verdicts.log ]]
  grep -q 'skip: stale' vlog.txt
  # A later trusted source for the restored head must reach the worker.
  cp -R batch/b7-example batch/b7-restored
  printf '{"state":"open","base":{"ref":"main"},"head":{"sha":"%s"}}\n' "$SHA_A" > pr.json
  (set +e; OMA_COMMENT_EVERY=99999999999 verdict b7-restored "$SHA_A" 3 url 0 1 failure 'batch #7' batch)
  grep -q 'pulls/7/files' api-calls
  grep -q 'invalid proof' work_1/reason.txt

  # A 503 during a classic review previously created an exact-head receipt.
  # The worker should retain the run and finish through the ordinary path later.
  rm "done/pr.7.$SHA_A"
  cp -R batch/b7-example batch/b7-retry
  gh() {
    case "$*" in
      'api repos/fixture/repository/pulls/7')
        if [[ -e "$ROOT/transient" ]]; then echo 'gh: HTTP 503' >&2; return 1; fi
        cat "$ROOT/pr.json"
        ;;
      'api repos/fixture/repository/pulls/7/files') echo '[{"filename":"proofs/example.lean","status":"added"}]' ;;
      *) return 1 ;;
    esac
  }
  export -f gh
  : > verdicts.log
  touch transient done/b7-retry.3
  OMA_ORDER_MODE=off
  (set +e; verdict b7-retry "$SHA_A" 3 url 0 1 failure 'batch #7' batch; [[ $ORDER_RETRY == 1 ]])
  [[ -e done/b7-retry.3 && ! -e "done/pr.7.$SHA_A" && ! -s verdicts.log ]]
  grep -q 'worker failed before a decision, retained for retry' vlog.txt
  rm transient; touch done/b7-retry.3
  (set +e; OMA_COMMENT_EVERY=99999999999 verdict b7-retry "$SHA_A" 3 url 0 1 failure 'batch #7' batch)
  [[ -e done/b7-retry.3 && -e "done/pr.7.$SHA_A" && $(wc -l < verdicts.log) == 1 ]]
)

# Acknowledged rows remain checkpointable and should not occupy a review slot.
(
  ROOT=$(mktemp -d); trap 'rm -rf -- "$ROOT"' EXIT
  SLOT_HEADS=(); OMA_ORDER_MODE=off
  printf '10.%s\t1105.1\n' "$SHA_A" > "$ROOT/writer-pending.tsv"
  load_durable_writer_hints
  valid_batch=$(row b10-aaaaaaaaaaaa "$SHA_A" success 'batch #10' batch)
  QL=("$legacy" "$valid_batch" "$check" "$wrong_batch" "$revised"); QI=0
  expect "$wrong_batch" ''; expect "$revised" ''
  [[ $(checkpoint) == "$(printf '%s\n' "$legacy" "$valid_batch" "$check")" ]]
  : > "$ROOT/writer-pending.tsv"; load_durable_writer_hints
  expect "$legacy" ''; expect "$valid_batch" ''; expect "$check" ''
)
