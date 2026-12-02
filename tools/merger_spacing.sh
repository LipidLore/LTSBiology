# The merger's ordinary and dedicated paths share this clock and main lock.
# Record a conservative deadline before transport in case the caller is killed.
writer_pacing_ready() {
  [[ ${OMA_WRITER_SPACING:-} == 1 ]] || return 0
  local now last gap
  [[ ${OMA_WRITER_RECONCILING:-} == 1 || ! -e $GITHUB_WORKSPACE/writer-block-main ]] || return 1
  now=$(date +%s) || return 1
  local turn
  if [[ ${OMA_WRITER_RECONCILING:-} != 1 && -f $GITHUB_WORKSPACE/writer-next-push ]]; then
    read -r turn < "$GITHUB_WORKSPACE/writer-next-push" || return 1
    [[ $turn =~ ^[0-9]+$ ]] && (( now >= turn )) || return 1
  fi
  read -r last < "${OMA_WRITER_CLOCK:-/tmp/oma-last-group-push}" || return 1
  # Review slots and the publisher may have older private checkouts.
  gap=$(tr -cd '0-9' 2>/dev/null < "$GITHUB_WORKSPACE/base/.github/merger-push-gap") || gap=
  gap=${gap:-${OMA_PUSH_GAP:-60}}
  [[ $last =~ ^[0-9]+$ && $gap =~ ^[0-9]+$ ]] || return 1
  gap=$((10#$gap))
  (( now >= last + (gap > 91 ? gap : 91) ))
}

writer_transport() {
  if [[ ${OMA_WRITER_SPACING:-} != 1 ]]; then "$@"; return; fi
  local rc=0 now
  writer_pacing_ready || return 75
  local clock=${OMA_WRITER_CLOCK:-/tmp/oma-last-group-push}
  now=$(date +%s) && printf '%s\n' "$((now + 100))" > "$clock" || return 75
  timeout -k 3 90 "$@" || rc=$?
  # API 5xx responses can be ambiguous. Keep the conservative deadline on
  # failure, including if the shell is interrupted while transport is open.
  (( rc != 0 )) || date +%s > "$clock" || return 75
  return "$rc"
}

writer_api_merge() (
  if [[ ${OMA_WRITER_SPACING:-} != 1 ]]; then gh "$@"; return; fi
  # No other transport can start while an API merge is outstanding.
  exec 8> /tmp/oma-git-merge-main.lock
  flock -w 2 8 || return 75
  export -f gh 2>/dev/null || true
  writer_transport bash -c 'gh "$@"' _ "$@"
)
