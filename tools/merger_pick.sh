# The queue rows and the spooled ones, one per line. A failed `gh api` prints GitHub's error body on stdout without a
# newline; a spool file ending in one was glued to the first row of the next file (30 Nov: three 404 bodies in front
# of the row of run 46441276222, #157494, which the malformed-row guard then dropped with the run). Every file now ends
# its last line, and GitHub error bodies at the start of a line are removed, so the row behind them is kept.
queue_input() {  # $1 the list of spool files
  { printf '%s\n' "${QL[@]:$QI}" && xargs -r awk 1 < "$1"; } |
    sed -E 's/^(\{"message":"[^"]*"(,"[a-z_]+":"[^"]*")*\})+//'
}
# A contributor can restore an earlier head without creating another check run.
# Only retire ordinary checks for the same PR, full head and conclusion.
load_sorted_merger_queue() {
  local -a ready=()
  : > dupes.txt || return 1
  sort -t$'\t' -k2,2n -k3,3nr next.tsv |
    awk -F'\t' -v D="$ROOT/done" '
      $10 != "" || $9 !~ /^check-proof #[1-9][0-9]*$/ || length($4) != 40 || $4 ~ /[^0-9a-f]/ {print; next}
      !seen[$9, $4, $8]++ {print; next}
      {print D "/" $3 "." $5 > "dupes.txt"}' > next_u.tsv || return 1
  # Bash can buffer mapfile reads from a regular file. A pipe makes this step
  # dominate dispatch time on a large queue and hides failures in the producer.
  sort -t$'\t' -k1,1n -k2,2n -k3,3n next_u.tsv | cut -f3- > ordered.tsv || return 1
  mapfile -t ready < ordered.tsv || return 1
  if [[ -s dupes.txt ]]; then
    xargs -r touch < dupes.txt || return 1
    DROPPED=$((DROPPED + $(wc -l < dupes.txt)))
  fi
  QL=("${ready[@]}"); QI=0
  xargs -r rm -f < spool.list || echo "queue: some incoming files will be retried" >&2
}

# Maintainers may defer a specific, diagnosed batch rejection while an
# independent check reviews the same revision. Keep the entire original row.
declare -A HELD_BATCH_ROWS=()
load_held_batch_rows() {
  local file="$ROOT/base/.github/merger-held-batch.tsv" row id sha attempt url updated conclusion title mode extra pr run
  HELD_BATCH_ROWS=()
  [[ -r $file ]] || return 0
  while IFS= read -r row || [[ -n $row ]]; do
    IFS=$'\t' read -r id sha attempt url updated conclusion title mode extra <<< "$row"
    [[ $attempt == 3 && $mode == batch && $conclusion == failure && -z $extra &&
       $sha =~ ^[0-9a-f]{40}$ && $title =~ ^batch\ #([1-9][0-9]*)$ ]] || continue
    pr=${BASH_REMATCH[1]}
    [[ $id == "b$pr-${sha:0:12}" || $id =~ ^b$pr-${sha:0:12}-r[1-9][0-9]*$ ]] || continue
    run=${url#"https://github.com/$REPO/actions/runs/"}; run=${run%%#*}
    [[ $run =~ ^[1-9][0-9]*$ && $url == "https://github.com/$REPO/actions/runs/$run#pr-$pr-${sha:0:12}" ]] || continue
    HELD_BATCH_ROWS[$id]=$row
  done < "$file"
}

# Coalescing green reviews needs only exact revision identities. It can run
# at the baseline slot count without changing the writer's filing-order policy.
review_coalescing_mode() {
  local control="$ROOT/base/.github/merger-coalesce-reviews" mode expiry extra
  COALESCE_REVIEWS=0
  [[ -r $control ]] && read -r mode expiry extra < "$control" || return 0
  if [[ $mode == use && -z $extra && $expiry =~ ^[1-9][0-9]{9}$ ]] && (( NOW < expiry )); then
    COALESCE_REVIEWS=1
  fi
}

# Hints avoid repeated dispatch. A worker independently reads the exact store
# state before reviewing a legacy row whose title cannot identify its PR.
declare -A DURABLE_WRITER_HEADS=() DURABLE_WRITER_RUNS=()
load_durable_writer_hints() {
  DURABLE_WRITER_HEADS=(); DURABLE_WRITER_RUNS=()
  local head run
  while IFS=$'\t' read -r head run; do
    if [[ $head =~ ^[1-9][0-9]{0,8}\.[0-9a-f]{40}$ && $run =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*\.[1-9][0-9]*$ ]]; then
      DURABLE_WRITER_HEADS[$head]=1
      DURABLE_WRITER_RUNS[$run]=${head#*.}
    fi
  done < "$ROOT/writer-pending.tsv"
  return 0
}

# Select one queue row without dispatching a second green check for a busy PR revision.
# QL[QI:] stays checkpointable. Only the selected row advances past the cursor.
pick_merger_row() {
  local pos index row id sha attempt url updated conclusion title mode number active
  local limit=$(( QI + 2 * SLOTS + 1 + ${#HELD_BATCH_ROWS[@]} + ${#DURABLE_WRITER_HEADS[@]} ))
  for ((pos=QI; pos<${#QL[@]} && pos<limit; pos++)); do
    IFS=$'\t' read -r id sha attempt url updated conclusion title mode <<< "${QL[pos]}"
    PICKED_HEAD=""; PICKED_SETTLED=0
    if (( ${#DURABLE_WRITER_HEADS[@]} )) && [[ $sha =~ ^[0-9a-f]{40}$ && $id =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ &&
         $attempt =~ ^[1-9][0-9]*$ ]]; then
      [[ ${DURABLE_WRITER_RUNS[$id.$attempt]:-} != "$sha" ]] || continue
      if [[ -z $mode && $id =~ ^[0-9]+$ && $title =~ ^check-proof\ \#([1-9][0-9]{0,8})$ ]]; then
        number=${BASH_REMATCH[1]}
        [[ -z ${DURABLE_WRITER_HEADS[$number.$sha]:-} ]] || continue
      elif [[ $mode == batch && $title =~ ^batch\ \#([1-9][0-9]{0,8})$ ]]; then
        number=${BASH_REMATCH[1]}
        if [[ $id == "b$number-${sha:0:12}" || $id =~ ^b$number-${sha:0:12}-r[1-9][0-9]*$ ]]; then
          [[ -z ${DURABLE_WRITER_HEADS[$number.$sha]:-} ]] || continue
        fi
      fi
    fi
    if [[ $mode == batch && $conclusion == failure && -n $id && ${HELD_BATCH_ROWS[$id]:-} == "${QL[pos]}" ]]; then
      number=${title#batch #}
      [[ -f "$ROOT/done/pr.$number.$sha" ]] || continue
      PICKED_SETTLED=1
    fi
    if [[ ( ${OMA_ORDER_MODE:-use} == use || ${COALESCE_REVIEWS:-0} == 1 ) &&
          $conclusion == success && $sha =~ ^[a-f0-9]{40}$ ]]; then
      if [[ -z $mode && $id =~ ^[0-9]+$ && $title =~ ^check-proof\ \#([0-9]+)$ ]]; then
        PICKED_HEAD="${BASH_REMATCH[1]}.$sha"
      elif [[ $mode == batch && $title =~ ^batch\ \#([0-9]+)$ ]]; then
        number=${BASH_REMATCH[1]}
        if [[ $id == "b$number-${sha:0:12}" || $id =~ ^b$number-${sha:0:12}-r[0-9]+$ ]]; then
          PICKED_HEAD="$number.$sha"
        fi
      fi
    fi
    if [[ -n $PICKED_HEAD ]]; then
      for active in "${SLOT_HEADS[@]}"; do
        [[ $active == "$PICKED_HEAD" ]] && continue 2
      done
    fi
    # Move the selected item to the cursor. Deferred items retain their order,
    # their run IDs and their original completion markers (if any).
    row=${QL[pos]}
    for ((index=pos; index>QI; index--)); do QL[index]=${QL[index-1]}; done
    QL[QI]=$row
    return 0
  done
  return 1
}

# A partial result is discarded by the caller. The usual sort, deduplication
# and completion markers stay with the dispatcher on both paths.
rank_ordinary_review_rows() {
  local control="$ROOT/base/.github/merger-queue-rank" mode expiry extra
  [[ -r $control && ! -s pending.txt ]] || return 1
  read -r mode expiry extra < "$control" || return 1
  [[ $mode == use && -z $extra && $expiry =~ ^[1-9][0-9]{9}$ ]] && (( NOW < expiry )) || return 1
  python3 -I "$ROOT/base/tools/merger_rank.py" > next.tsv && [[ ! -s pending.txt ]]
}

rank_merger_queue() {
  rank_ordinary_review_rows && return 0
  local ID SHA ATT URL UPD CONC TITLE MODE N P PRIO=" "
  # tools/merger_priority.txt: PRs served in the P=0 lane (still by PR number); only ids no other queued PR touches
  [ -s "$ROOT/base/tools/merger_priority.txt" ] && PRIO=" $(sed 's/#.*//; s/[^0-9]/ /g' "$ROOT/base/tools/merger_priority.txt" | tr -s ' \n' '  ') "
  : > next.tsv || return 1
  while IFS=$'\t' read -r ID SHA ATT URL UPD CONC TITLE MODE; do
    [ -n "$ID" ] || continue
    [ -n "$CONC" ] || { echo "$ID" >> watch.txt; continue; }   # not finished yet
    [ "$CONC" = skipped ] && continue   # check-proof switched off (vars.OMA_CHECK_PROOF): the batch checker answers
    # a fork's first run waiting for approval never runs (no artifact, no verdict): the batch checker answers it
    [ "$CONC" = action_required ] && { touch "done/$ID.$ATT"; continue; }
    [ -e "done/$ID.$ATT" ] && continue
    [ -s pending.txt ] && grep -qx "$SHA" pending.txt 2>/dev/null && { touch "done/$ID.$ATT"; continue; }   # an old verdict job reports it
    N=999999; [[ "$TITLE" =~ ([0-9]+)$ ]] && N=${BASH_REMATCH[1]}
    # rejections and faults first: they merge nothing, so the filing order does not apply to them, and their authors
    # should hear at once; accepted runs stay oldest pull request first
    P=1; [ "$CONC" = success ] || [ -n "${MODE:-}" ] || P=0
    [[ $PRIO == *" $N "* ]] && P=0
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$P" "$N" "$ID" "$SHA" "$ATT" "$URL" "$UPD" "$CONC" "$TITLE" "${MODE:-}" >> next.tsv || return 1
  done < all.tsv
}
