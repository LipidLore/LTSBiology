# The batch checker answers every pull request whose check-proof run never happened (startup_failure, or a
# first-time contributor's run stuck at action_required). Its */30 schedule is dropped by GitHub under load: on
# 30 Nov no batch-check run started from 02:53 to 07:45 UTC, so new PRs waited hours without a verdict. The merger
# asks for one itself (workflow_dispatch with the workflow's own token, like the successor request) when no
# batch-check run is queued or in progress and the last one started more than 30 minutes ago. A run left
# "queued" for over 4 hours with no job is not counted as busy (a dispatched deploy stayed queued all night on 29 Nov).
# Needs: GH_BIN GH_TOKEN_BASE REPO. Prints one line when it dispatched or was refused; silent otherwise.
BATCH_DISPATCH_GAP=${BATCH_DISPATCH_GAP:-1800}
batch_check_state() {  # "busy", or the epoch of the latest start (0 when there is no run)
  GH_TOKEN="$GH_TOKEN_BASE" timeout 60 "$GH_BIN" api "repos/$REPO/actions/workflows/batch-check.yml/runs?per_page=20" \
    --jq '(.workflow_runs // []) as $r
      | if any($r[]; .status != "completed" and ((.created_at | fromdateiso8601) > now - 14400)) then "busy"
        else ([$r[] | (.run_started_at // .created_at) | fromdateiso8601] | max // 0 | floor | tostring) end' 2>/dev/null
}
request_batch_check() {  # $1: now (epoch seconds)
  local now=$1 st
  st=$(batch_check_state) || return 0
  [[ $st == busy || ! $st =~ ^[0-9]+$ ]] && return 0
  (( now - st >= BATCH_DISPATCH_GAP )) || return 0
  if GH_TOKEN="$GH_TOKEN_BASE" timeout 60 "$GH_BIN" api -X POST "repos/$REPO/actions/workflows/batch-check.yml/dispatches" -f ref=main >/dev/null 2>&1; then
    echo "$(date -u +%H:%M:%S) merger: batch-check requested (last run started $(( (now - st) / 60 )) min ago)"
  else
    echo "$(date -u +%H:%M:%S) merger: batch-check request refused"
  fi
}
