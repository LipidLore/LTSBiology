#!/usr/bin/env bash
# Back off review admissions while GitHub is failing the workers' reads.
#
# 1 Dec: in four minutes 91 of 96 worker attempts died on their first GitHub read (HTTP 503 and spurious 422
# "too many files changed"), and one of 54 slots retried each at once, adding load while GitHub was failing.
#
# Each worker's outcome is one line in $ROOT/gh-health.tsv: "<epoch> F" when verdict_one.sh failed on a GitHub
# server error, "<epoch> S" when it returned 0. Other failures are not counted. Once a minute the dispatcher reads
# the last three minutes:
#   - at least 8 outcomes and half or more failed: the admission cap halves (never below 4) and new admissions pause
#     (30 s, doubling to 300 s while it lasts);
#   - the cap is on and the last three minutes had a success and no failure, or at least 4 outcomes with fewer than
#     one in five failed (a capped pool of slow workers finishes few): the cap grows by 8 and any pause ends;
#     at the dispatcher's own target the cap is lifted;
#   - anything else changes nothing.
# Running workers are never stopped. Trusted switch on main: .github/merger-github-backoff = "use <expiry epoch>";
# delete it (or let it expire) to turn this off.

GH_BACKOFF_CAP=${GH_BACKOFF_CAP:-0}      # 0: no cap
GH_BACKOFF_UNTIL=${GH_BACKOFF_UNTIL:-0}  # no new admission before this time
GH_BACKOFF_PAUSE=${GH_BACKOFF_PAUSE:-0}
GH_BACKOFF_LAST=${GH_BACKOFF_LAST:-0}
GH_BACKOFF_ERRORS='HTTP (5[0-9][0-9]|422|429)|too many files changed|haproxy|Something went wrong|heavy server load|GitHub read failed or timed out'

github_backoff_on() {  # $1 now
  local control="$ROOT/base/.github/merger-github-backoff" mode expiry extra
  [[ -r $control ]] || return 1
  read -r mode expiry extra < "$control" || return 1
  [[ $mode == use && -z $extra && $expiry =~ ^[1-9][0-9]{9}$ ]] && (( ${1:-$(date -u +%s)} < expiry ))
}

github_backoff_record() {  # $1 exit code of verdict_one.sh, $2 its log
  github_backoff_on || return 0
  local mark=S
  if [[ $1 != 0 ]]; then
    grep -qE "$GH_BACKOFF_ERRORS" "$2" 2>/dev/null || return 0
    mark=F
  fi
  printf '%s %s\n' "$(date -u +%s)" "$mark" >> "$ROOT/gh-health.tsv"
}

github_backoff_update() {  # $1 now, $2 the dispatcher's own target
  local now=$1 target=$2 total=0 failed=0 t m cap
  if ! github_backoff_on "$now"; then
    GH_BACKOFF_CAP=0; GH_BACKOFF_UNTIL=0; GH_BACKOFF_PAUSE=0
    return 0
  fi
  (( now - GH_BACKOFF_LAST >= 60 )) || return 0
  GH_BACKOFF_LAST=$now
  [[ -s $ROOT/gh-health.tsv ]] || return 0
  while read -r t m; do
    [[ $t =~ ^[1-9][0-9]{9}$ ]] && (( t <= now && now - t <= 180 )) || continue
    total=$(( total + 1 ))
    [[ $m == F ]] && failed=$(( failed + 1 ))
  done < <(tail -n 400 "$ROOT/gh-health.tsv")
  cap=$(( GH_BACKOFF_CAP > 0 ? GH_BACKOFF_CAP : target ))
  if (( total >= 8 && 2 * failed >= total )); then
    cap=$(( cap / 2 )); (( cap >= 4 )) || cap=4
    GH_BACKOFF_PAUSE=$(( GH_BACKOFF_PAUSE > 0 ? 2 * GH_BACKOFF_PAUSE : 30 ))
    (( GH_BACKOFF_PAUSE <= 300 )) || GH_BACKOFF_PAUSE=300
    GH_BACKOFF_CAP=$cap; GH_BACKOFF_UNTIL=$(( now + GH_BACKOFF_PAUSE ))
    echo "$(date -u +%H:%M:%S) github backoff: $failed of $total worker reads failed in 3 min; cap $cap, admissions paused ${GH_BACKOFF_PAUSE}s" >> "$ROOT/merger_out.txt"
  elif (( GH_BACKOFF_CAP > 0 && total > failed && (failed == 0 || (total >= 4 && 5 * failed < total)) )); then
    GH_BACKOFF_PAUSE=0; GH_BACKOFF_UNTIL=0; cap=$(( cap + 8 ))
    if (( cap >= target )); then
      GH_BACKOFF_CAP=0
      echo "$(date -u +%H:%M:%S) github backoff: lifted ($failed of $total worker reads failed in 3 min)" >> "$ROOT/merger_out.txt"
    else
      GH_BACKOFF_CAP=$cap
      echo "$(date -u +%H:%M:%S) github backoff: cap raised to $cap ($failed of $total worker reads failed in 3 min)" >> "$ROOT/merger_out.txt"
    fi
  fi
  if (( $(wc -l < "$ROOT/gh-health.tsv") > 2000 )); then
    tail -n 400 "$ROOT/gh-health.tsv" > "$ROOT/gh-health.tmp" && mv -f "$ROOT/gh-health.tmp" "$ROOT/gh-health.tsv"
  fi
  return 0
}

github_backoff_admits() {  # $1 now; RUNNING_REVIEWS is the dispatcher's count of running reviews
  (( $1 >= GH_BACKOFF_UNTIL )) && (( GH_BACKOFF_CAP == 0 || ${RUNNING_REVIEWS:-0} < GH_BACKOFF_CAP ))
}
