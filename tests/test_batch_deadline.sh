#!/usr/bin/env bash
# tools/batch_check.sh: every shard of the 64 uses the pinned merge refs and the census's route map (shards 32-63 used
# to fetch every open pull request's merge ref by name and timed out at 90 minutes), and describe() starts no new
# fetch after the worker's deadline, on either path.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d); trap '[[ -n ${KEEP:-} ]] || rm -rf "$scratch"' EXIT
export BC="$scratch/bc" WS="$scratch/ws" SHARD=0 SHARDS=64
mkdir -p "$BC" "$WS"
sed '/^case "$CMD" in/,$d' "$repo/tools/batch_check.sh" > "$scratch/shard.sh"
source "$scratch/shard.sh"
set +u
# which shards pin their refs
for SHARD in 0 7 24 31 32 40 63; do SHARDS=64 uses_pinned_refs; done
SHARDS=16 SHARD=3 uses_pinned_refs
! SHARDS=48 SHARD=24 uses_pinned_refs
! SHARDS=4 SHARD=1 uses_pinned_refs
# git stub: fetches are recorded, no merge ref is ever held
git() {
  case " $* " in
    *" fetch "*) echo "$*" >> "$scratch/fetches" ;;
    *" for-each-ref "*) ;;
  esac
  return 0
}
oid() { printf 'f%039x' "$1"; }
: > "$BC/missing.txt"
for i in $(seq 1 500); do printf '%s %s %s\n' "$i" "$(oid $((i + 1000)))" "$(oid "$i")" >> "$BC/missing.txt"; done
# before the deadline: all 500 pinned refs in two fetches of at most 400
SHARD=40 SHARDS=64; BATCH_DEADLINE=$(( $(date -u +%s) + 600 )); : > "$scratch/fetches"
fetch_batch_refs
[[ $(wc -l < "$scratch/fetches") == 2 ]]
# after it: no fetch at all
BATCH_DEADLINE=$(( $(date -u +%s) - 1 )); : > "$scratch/fetches"
fetch_batch_refs > "$scratch/log"
[[ ! -s "$scratch/fetches" ]]; grep -q "deadline reached, 500 merge refs left unfetched" "$scratch/log" || { cat "$scratch/log"; exit 1; }
# a stop file counts as the deadline too
BATCH_DEADLINE=$(( $(date -u +%s) + 600 )); touch "$BC/stop"; : > "$scratch/fetches"
fetch_batch_refs > /dev/null
[[ ! -s "$scratch/fetches" ]]; rm "$BC/stop"
# the named-ref path (a shard count other than 64): 100 refs per fetch before the deadline, none after it
SHARDS=48 SHARD=40
: > "$BC/rej.tsv"; : > "$BC/meta.tsv"; rm -f "$BC/reviewed.tsv" "$BC/other_routes.tsv"
awk '{print $1, $2, $3}' "$BC/missing.txt" > "$BC/open.txt"
: > "$scratch/fetches"; describe > /dev/null
[[ $(wc -l < "$scratch/fetches") == 5 ]]
BATCH_DEADLINE=$(( $(date -u +%s) - 1 )); : > "$scratch/fetches"
describe > "$scratch/log"
[[ ! -s "$scratch/fetches" ]]; grep -q "deadline reached, 500 merge refs left unfetched" "$scratch/log" || { cat "$scratch/log"; exit 1; }
# no deadline set (by hand): fetches as before
unset BATCH_DEADLINE; : > "$scratch/fetches"; describe > /dev/null
[[ $(wc -l < "$scratch/fetches") == 5 ]]
echo "batch deadline: all 64 shards pin their refs, describe() stops fetching at the deadline: passed."
