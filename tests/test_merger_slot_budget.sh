#!/usr/bin/env bash
# review_slot_budget (tools/merger_workers.sh): with sparse slot copies the disk holds more review slots than the
# full-copy estimate; sparse slots count at their measured size + 25%, others at a full copy, existing slots' space
# is theirs, 3 GB + three refreshing copies stay free, never above MAX_TRIAL_SLOTS; off or unreadable: no answer.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
ROOT=$(mktemp -d); trap 'rm -rf "$ROOT"' EXIT
source "$repo/tools/merger_workers.sh"
B="$ROOT/base"; mkdir -p "$B/proofs" "$B/.github"
NOW=$(date -u +%s); policy="$B/.github/merger-sparse-slots"
# du is stubbed: base 1400 MB of which proofs 600 MB, existing slots as given in SLOT_MB
du() {
  local arg last="${!#}"
  if [[ $last == "$B" ]]; then
    for arg in "$@"; do [[ $arg == "--exclude=$B/proofs" ]] && { printf '800\t%s\n' "$B"; return; }; done
    printf '1400\t%s\n' "$B"; return
  fi
  printf '%s\t%s\n' "${SLOT_MB[${last##*_}]:-0}" "$last"
}
declare -A SLOT_MB=()
MAX_TRIAL_SLOTS=56
echo "use 54 $(( NOW + 3600 ))" > "$policy"
# fresh runner, 51,450 MB free, full copy 1,420 MB: (800+20)*5/4 = 1,025 MB per sparse slot
# avail = 51450 - 3072 - 3*1420 = 44118 -> 43 slots (the full-copy estimate gave 34)
[[ $(review_slot_budget "$B" 51450 1420) == 43 ]]
# slots beyond the sparse limit cost a full copy: limit 10 -> 10 sparse (10,250) + 23 full (32,660) = 42,910 -> 33
echo "use 10 $(( NOW + 3600 ))" > "$policy"; [[ $(review_slot_budget "$B" 51450 1420) == 33 ]]
echo "use 54 $(( NOW + 3600 ))" > "$policy"
# existing slots' space counts as theirs (restart on a busy runner): 40 slots of 1,000 MB, 10,000 MB free
for s in $(seq 1 40); do mkdir -p "$ROOT/base_$s"; SLOT_MB[$s]=1000; done
# avail = 10000 + 40000 - 3072 - 4260 = 42668 -> 41
[[ $(review_slot_budget "$B" 10000 1420) == 41 ]]
rm -rf "$ROOT"/base_*; SLOT_MB=()
# never above MAX_TRIAL_SLOTS
[[ $(review_slot_budget "$B" 500000 1420) == 56 ]]
MAX_TRIAL_SLOTS=48; [[ $(review_slot_budget "$B" 500000 1420) == 48 ]]; MAX_TRIAL_SLOTS=56
# too little room: no answer (the full-copy estimate applies)
! review_slot_budget "$B" 7000 1420
# off, expired, malformed, unreadable sizes: no answer
rm "$policy"; ! review_slot_budget "$B" 51450 1420
echo "use 54 $(( NOW - 1 ))" > "$policy"; ! review_slot_budget "$B" 51450 1420
echo "use 54 $(( NOW + 3600 )) x" > "$policy"; ! review_slot_budget "$B" 51450 1420
echo "use 54 $(( NOW + 3600 ))" > "$policy"
! review_slot_budget "$B" unknown 1420
! review_slot_budget "$B" 51450 800     # a "sparse" copy no smaller than a full one
echo "slot budget: sparse sizes, mixed slots, existing slots, ceiling and fallbacks passed."
