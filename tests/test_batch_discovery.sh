#!/usr/bin/env bash
# Share one exact snapshot. Only the owner derives its own metadata and picks.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
source_repo="$scratch/source"
git init -qb main "$source_repo"
git -C "$source_repo" config user.name Fixture
git -C "$source_repo" config user.email fixture@example.invalid
git -C "$source_repo" config uploadpack.allowFilter true
git -C "$source_repo" commit --allow-empty -qm base
base=$(git -C "$source_repo" rev-parse HEAD)

filing() {
  local pr="$1" file head merge
  shift
  git -C "$source_repo" switch -q --detach "$base"
  for file; do
    mkdir -p "$source_repo/${file%/*}"
    printf '%s\n' "$pr" > "$source_repo/$file"
  done
  git -C "$source_repo" add .
  git -C "$source_repo" commit -qm "#$pr"
  head=$(git -C "$source_repo" rev-parse HEAD)
  merge=$(git -C "$source_repo" commit-tree "$head^{tree}" -p "$base" -p "$head" -m "merge #$pr")
  git -C "$source_repo" update-ref "refs/pull/$pr/head" "$head"
  git -C "$source_repo" update-ref "refs/pull/$pr/merge" "$merge"
}

filing 100 proofs/target.lean
filing 101 proofs/target.lean
filing 102 proofs/target.lean docs/other
filing 103 docs/another
filing 104 proofs/target.lean
git -C "$source_repo" update-ref refs/pull/104/head refs/pull/103/head
git -C "$source_repo" switch -q main
export SHARDS=64 BATCH_CENSUS="$scratch/census"
mkdir "$BATCH_CENSUS"

checkout() {
  git clone -q --depth 1 "file://$source_repo" "$1"
  mkdir "$1/tools"
  cp "$repo/tools/batch_routes.py" "$1/tools/"
}

export WS="$scratch/leader" BC="$scratch/leader-state"
checkout "$WS"
bash "$repo/tools/batch_check.sh" discover /dev/null /dev/null /dev/null "$BATCH_CENSUS/discovery.tsv"
(( $(wc -l < "$BATCH_CENSUS/discovery.tsv") == 4 ))
grep -q $'^102\t.*\t#102$' "$BATCH_CENSUS/discovery.tsv"
grep -q $'^103\t.*\t-$' "$BATCH_CENSUS/discovery.tsv"
[[ $(grep -c 'proofs/target.lean$' "$BATCH_CENSUS/discovery.tsv") == 2 ]]

export WS="$scratch/worker" BC="$scratch/worker-state"
checkout "$WS"
source <(sed '/^case "\$CMD" in/,$d' "$repo/tools/batch_check.sh")
touch "$BC/meta.tsv"
read_open_refs
owner=$(python3 -c 'import zlib; print(zlib.crc32(b"proofs/target.lean") % 64)')
other=$(( (owner + 1) % 64 ))
declare -a LANE_ITEM=()
SHARD=$other
load_worker_routes
describe
! grep -qE '^10[01] ' "$BC/new.txt"
grep -q '^104 ' "$BC/new.txt" # A stale advertised head falls back to local verification.
[[ -z $(pick 2) || $(pick 2) == 102\ * ]]

SHARD=$owner
load_worker_routes
describe
grep -q '^100 ' "$BC/new.txt"
grep -q '^101 ' "$BC/new.txt"
[[ $(pick 0) == 100\ * && $(pick 2) == 100\ * ]]
awk '$1 == 100 {print $1 "\t" $2 "\t1"}' "$BC/open.txt" > "$BC/done.tsv"
[[ $(pick 2) == 101\ * ]]
echo "shared discovery: exact routing, owner verification, staleness and filing order passed."
