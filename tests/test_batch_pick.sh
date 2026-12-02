#!/usr/bin/env bash
# pick() in tools/batch_check.sh: one pick in three takes the freshest group, one the freshest among heads older than
# the census minus 15 minutes (check-proof had time to answer those, so what is left has no verdict at all), one the
# oldest pull request. Without a readable census cursor, or with no settled head, the second falls back to the first.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export BC="$T/bc" WS="$T/ws" BATCH_CENSUS="$T/census" SHARD=0 SHARDS=1
mkdir -p "$BC" "$WS" "$BATCH_CENSUS"
sed '/^case "$CMD" in/,$d' "$repo/tools/batch_check.sh" > "$T/shard.sh"
source "$T/shard.sh"
declare -a LANE_ITEM=()
now=$(date -u +%s)
h() { printf '%040d' "$1"; }
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }
# PR 1: oldest; PR 2: committed 5.5 h ago; PR 3: committed after the census (an hour ago); one file each
printf '1 %s m1\n2 %s m2\n3 %s m3\n' "$(h 1)" "$(h 2)" "$(h 3)" > "$BC/open.txt"
printf 'm1\t%s\t%d\t1\tproofs/a.lean\t1\nm2\t%s\t%d\t1\tproofs/b.lean\t1\nm3\t%s\t%d\t1\tproofs/c.lean\t1\n' \
  "$(h 1)" $((now - 50000)) "$(h 2)" $((now - 20000)) "$(h 3)" $((now - 100)) > "$BC/meta.tsv"
iso $((now - 3600)) > "$BATCH_CENSUS/cursor"
[[ $(pick 0) == "3 $(h 3) m3" ]]   # freshest
[[ $(pick 1) == "2 $(h 2) m2" ]]   # freshest the census could see
[[ $(pick 2) == "1 $(h 1) m1" ]]   # oldest
[[ $(pick 4) == "2 $(h 2) m2" && $(pick 3) == "3 $(h 3) m3" ]]
# a head 10 minutes older than the census is still within check-proof's window: not settled
iso $((now - 100 + 600)) > "$BATCH_CENSUS/cursor"; [[ $(pick 1) == "2 $(h 2) m2" ]]
iso $((now - 100 + 900)) > "$BATCH_CENSUS/cursor"; [[ $(pick 1) == "3 $(h 3) m3" ]]   # exactly 15 min: settled
# no settled head: the freshest; no cursor or an unreadable one: the freshest
iso $((now - 60000)) > "$BATCH_CENSUS/cursor"; [[ $(pick 1) == "3 $(h 3) m3" ]]
echo garbage > "$BATCH_CENSUS/cursor"; [[ $(pick 1) == "3 $(h 3) m3" ]]
rm "$BATCH_CENSUS/cursor"; [[ $(pick 1) == "3 $(h 3) m3" ]]
# answered heads (rej.tsv, done.tsv) are never picked
iso $((now - 3600)) > "$BATCH_CENSUS/cursor"
printf '2\t%s\t%s\n' "$(h 2)" "$(iso $((now - 20000)))" > "$BC/rej.tsv"
[[ $(pick 1) == "1 $(h 1) m1" ]]

# PRs 3 and 4 compete for PR 1's proof file. Prefer unrelated PR 2 on fresh
# turns after the older proof passes. Preserve the oldest turn and don't idle.
: > "$BC/rej.tsv"
rm "$BATCH_CENSUS/cursor"
sed 's|proofs/c.lean|proofs/a.lean|' "$BC/meta.tsv" > "$BC/competing.tsv"
mv "$BC/competing.tsv" "$BC/meta.tsv"
printf '4 %s m4\n' "$(h 4)" >> "$BC/open.txt"
printf 'm4\t%s\t%d\t1\tproofs/a.lean\t1\n' "$(h 4)" "$now" >> "$BC/meta.tsv"
mkdir "$BC/accepted"
printf 'proofs/a.lean\n' > "$BC/accepted/file"
printf '{"verdict":"accepted"}\n' > "$BC/accepted/verdict.json"
record "$BC/accepted" 1 m1 "$(h 1)" > /dev/null
cp "$BC/recent-accepts.tsv" "$T/recent"
cp "$BC/open.txt" "$T/open"
[[ $(pick 0) == "2 $(h 2) m2" && $(pick 1) == "2 $(h 2) m2" ]]
[[ $(pick 2) == "2 $(h 2) m2" ]]
sed '/^2 /d' "$T/open" > "$BC/open.txt"
[[ $(pick 0) == "3 $(h 3) m3" && $(pick 2) == "3 $(h 3) m3" ]]
cp "$T/open" "$BC/open.txt"

# A changed head, a completed review, or expired hint restores normal picks.
sed "s/^1 $(h 1) m1/1 $(h 5) m1/" "$T/open" > "$BC/open.txt"
[[ $(pick 0) == "3 $(h 3) m3" ]]
cp "$T/open" "$BC/open.txt"
printf '1\t%s\n' "$(h 1)" > "$BC/reviewed.tsv"
[[ $(pick 0) == "3 $(h 3) m3" ]]
rm "$BC/reviewed.tsv"
printf '1\t%s\t%d\tproofs/a.lean\n' "$(h 1)" $((now - 600)) > "$BC/recent-accepts.tsv"
[[ $(pick 0) == "3 $(h 3) m3" ]]

# Recent exact green hints work outside the original eight shards. An explicit
# request to recover a missing verdict takes precedence over either hint.
printf '%d\n3\t%s\n' "$now" "$(h 3)" > "$BATCH_CENSUS/green-queue.tsv"
[[ $(pick 0) == "2 $(h 2) m2" ]]
cp "$T/recent" "$BC/recent-accepts.tsv"
printf '3\t%s\t%d\n' "$(h 3)" "$now" > "$BC/recheck.tsv"
[[ $(pick 0) == "3 $(h 3) m3" ]]
echo "batch pick: freshest, settled, oldest and pending-verdict preferences passed."
