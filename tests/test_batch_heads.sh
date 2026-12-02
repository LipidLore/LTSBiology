#!/usr/bin/env bash
# Pull requests GitHub gave no merge ref (tools/batch_heads.py, .github/batch-head-routes): the census describes them
# from their head (exactly one parent that main contains, exactly one added file, not on main), caches each head, and
# routes only those; the owning shard proves it again and checks the head in place of the merge commit, with the same
# file and verdict path as through a merge ref; the merger's one-file re-check (verdict_one.sh head_files) agrees.
# Everything else (file on main, two paths, a changed or deleted file, a rename, two parents, more commits, unrelated
# history, a parent older than the graph) is not described and waits for its merge ref, as today.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap '[[ -n ${KEEP:-} ]] || rm -rf "$T"' EXIT
src="$T/source"
g() { git -C "$src" "$@"; }
git init -qb main "$src"
g config user.name Fixture; g config user.email fixture@example.invalid
g config uploadpack.allowFilter true; g config uploadpack.allowAnySHA1InWant true
mkdir -p "$src/tools" "$src/proofs" "$src/statements" "$src/reductions" "$src/data" "$src/.github"
cp "$repo/tools/batch_heads.py" "$repo/tools/batch_routes.py" "$repo/tools/batch_check.sh" "$src/tools/"
cp "$repo/.github/batch-head-routes" "$src/.github/"
echo old > "$src/proofs/Old.lean"; echo s > "$src/statements/S.lean"; touch "$src/data/.keep" "$src/reductions/.keep"
g add -A; g commit -qm base; BASE=$(g rev-parse HEAD)
for i in 1 2 3; do echo "$i" > "$src/statements/main$i.lean"; g add -A; g commit -qm "main $i"; done
echo main > "$src/proofs/OnMain.lean"; g add -A; g commit -qm "main adds OnMain"; MAIN=$(g rev-parse HEAD)

pull() {  # number, then: a file to add (path=content), "rm path", "mv a b", or "two-parents"; based on BASE
  local pr=$1 op; shift
  g switch -q --detach "$BASE"
  for op; do
    case $op in
      rm\ *) g rm -q "${op#rm }" ;;
      mv\ *) read -r _ a b <<< "$op"; g mv "$a" "$b" ;;
      *=*) mkdir -p "$src/$(dirname "${op%%=*}")"; printf '%s\n' "${op#*=}" > "$src/${op%%=*}"; g add -A ;;
    esac
  done
  g commit -qm "#$pr"; g update-ref "refs/pull/$pr/head" HEAD
}
pull 101 proofs/new.lean=new
pull 102 proofs/OnMain.lean=other           # the file is on main by now
pull 103 proofs/a.lean=a proofs/b.lean=b      # two paths
pull 104 proofs/Old.lean=shorter              # a changed file
pull 105 "mv proofs/Old.lean proofs/Renamed.lean"
pull 106 "rm statements/S.lean"
pull 107 junk.txt=x; g switch -q --detach refs/pull/107/head; echo two > "$src/proofs/two.lean"; g add -A
g commit -qm "#107 second"; g update-ref refs/pull/107/head HEAD     # its parent is its own commit, not main's
g switch -q --detach "$BASE"; g merge -q --no-ff --no-edit -m "#108" refs/pull/101/head; g update-ref refs/pull/108/head HEAD
g switch -q --orphan hostile; g rm -rfq . 2>/dev/null || true
for i in $(seq 1 30); do echo "$i" > "$src/x$i"; g add -A; g commit -qm "unrelated $i"; done
mkdir -p "$src/proofs"; echo x > "$src/proofs/x.lean"; g add -A; g commit -qm "#109"; g update-ref refs/pull/109/head HEAD
pull 111 proofs/merged.lean=m                 # this one has a merge ref: today's path, untouched
g switch -q --detach "$MAIN"; g merge -q --no-ff --no-edit refs/pull/111/head; g update-ref refs/pull/111/merge HEAD
# what GitHub's merge of #101 would show (only for comparison: #101 has no merge ref)
g switch -q --detach "$MAIN"; g merge -q --no-ff --no-edit refs/pull/101/head; M101=$(g rev-parse HEAD)
g switch -q main
H() { g rev-parse "refs/pull/$1/head"; }

# --- the census: GraphQL listing (stub gh), describe, cache --------------------------------------------------------
mkdir -p "$T/bin"
cat > "$T/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$FAKE_CALLS"
cat "$FAKE_PAGE"
EOF
chmod +x "$T/bin/gh"
nodes=""; for pr in 111 109 108 107 106 105 104 103 102 101; do nodes+="{\"number\":$pr,\"headRefOid\":\"$(H $pr)\",\"baseRefName\":\"main\"},"; done
nodes+="{\"number\":120,\"headRefOid\":\"$(H 101)\",\"baseRefName\":\"other\"}"
printf '{"data":{"repository":{"pullRequests":{"pageInfo":{"hasNextPage":false,"endCursor":"x"},"nodes":[%s]}}}}' "$nodes" > "$T/page.json"
export FAKE_PAGE="$T/page.json" FAKE_CALLS="$T/calls" PATH="$T/bin:$PATH" REPO=o/r SHARDS=64
census() {  # $1 name, $2 previous cache
  export WS="$T/$1-ws" BC="$T/$1-bc"
  git clone -q --depth 1 --filter=blob:none "file://$src" "$WS"   # blobless, like actions/checkout with sparse-checkout
  HEAD_ROUTES_OUT="$T/$1-routes.tsv" HEAD_CACHE="$2" HEAD_CACHE_OUT="$T/$1-heads.tsv" \
    bash "$repo/tools/batch_check.sh" discover /dev/null /dev/null /dev/null "$T/$1-discovery.tsv" > "$T/$1.log" 2>&1 ||
    { cat "$T/$1.log"; exit 1; }
}
census first /dev/null
grep -q "heads: 9 open pull requests without a merge ref" "$T/first.log" || { cat "$T/first.log"; exit 1; }
# only #101 is described from its head, with the file GitHub's merge would show
[[ $(cat "$T/first-routes.tsv") == "101"$'\t'"$(H 101)"$'\t'"proofs/new.lean" ]] || { cat "$T/first-routes.tsv"; exit 1; }
[[ $(g diff --name-status "$M101^1" "$M101") == "A"$'\t'"proofs/new.lean" ]]
# depth 2 at most, even for 31 commits of unrelated history
[[ $(git -C "$T/first-ws" rev-list --count refs/oma/h/109) == 2 ]]
# cached: heads whose answer depends on the head alone (not 102: main may change; not 107/109: main may change too)
for pr in 101 103 104 105 106 108; do grep -q "^$(H $pr)"$'\t' "$T/first-heads.tsv" || { echo "#$pr not cached"; exit 1; }; done
for pr in 102 107 109; do ! grep -q "^$(H $pr)" "$T/first-heads.tsv" || { echo "#$pr cached"; exit 1; }; done
# the next census reuses the cache: no fetch for cached heads, same routes
census second "$T/first-heads.tsv"
cmp "$T/first-routes.tsv" "$T/second-routes.tsv"
! git -C "$T/second-ws" rev-parse -q --verify refs/oma/h/101 >/dev/null || { echo "cached head fetched again"; exit 1; }
git -C "$T/second-ws" rev-parse -q --verify refs/oma/h/102 >/dev/null
# a cached route is checked against main again: once main has the file, no route
g switch -q main; echo landed > "$src/proofs/new.lean"; g add -A; g commit -qm "main gets new.lean"
census third "$T/first-heads.tsv"
[[ ! -s "$T/third-routes.tsv" ]] || { echo "route kept for a file now on main"; exit 1; }
g reset -q --hard "$MAIN"
# a parent older than the graph: not described, not cached
HEAD_GRAPH_DEPTH=2 census shallow /dev/null
[[ ! -s "$T/shallow-routes.tsv" ]] && ! grep -q "^$(H 101)" "$T/shallow-heads.tsv"
# switched off: nothing listed, nothing described
g rm -q .github/batch-head-routes; g commit -qm off; census off /dev/null
[[ ! -s "$T/off-routes.tsv" && ! -e "$T/off-bc/heads_open.txt" ]]
g reset -q --hard "$MAIN"

# --- the shards ------------------------------------------------------------------------------------------------------
mkdir -p "$T/census"; cp "$T/first-routes.tsv" "$T/census/head-routes.tsv"
owner=$(python3 -c 'import zlib; print(zlib.crc32(b"proofs/new.lean") % 64)'); other=$(( (owner + 1) % 64 ))
shard() {  # $1 shard: describe once, print its pick
  export WS="$T/s$1-ws" BC="$T/s$1-bc" BATCH_CENSUS="$T/census" SHARD=$1
  rm -rf "$WS" "$BC"; mkdir -p "$BC"; git clone -q --depth 1 --filter=blob:none "file://$src" "$WS"   # blobless, like actions/checkout with sparse-checkout
  (
    source <(sed '/^case "\$CMD" in/,$d' "$repo/tools/batch_check.sh")
    declare -a LANE_ITEM=()
    touch "$BC/meta.tsv"; load_worker_routes; read_open_refs; describe 2> "$BC/describe.log"
    pick 0
  )
}
# another shard lists #101 but never fetches it
[[ -z $(shard "$other") ]]
grep -q "^101 $(H 101) $(H 101)$" "$T/s$other-bc/open.txt"
! git -C "$T/s$other-ws" rev-parse -q --verify refs/oma/h/101 >/dev/null
# the owner proves it from the head and picks it with the head in place of the merge commit
[[ $(shard "$owner") == "101 $(H 101) $(H 101)" ]]
grep -q "^$(H 101)"$'\t'"$(H 101)"$'\t'"[0-9]*"$'\t'"1"$'\t'"proofs/new.lean"$'\t'"1$" "$T/s$owner-bc/meta.tsv"
# prepare(): the same file and content for the check as through GitHub's merge commit
(
  export WS="$T/s$owner-ws" BC="$T/s$owner-bc"
  source <(sed '/^case "\$CMD" in/,$d' "$repo/tools/batch_check.sh")
  rc=0; prepare "$T/w-head" 101 "$(H 101)" || rc=$?; [[ $rc == 1 ]]
  git -C "$WS" fetch -q --depth 2 "file://$src" "+$M101:refs/oma/m/101"
  rc=0; prepare "$T/w-merge" 101 "$M101" || rc=$?; [[ $rc == 1 ]]
  cmp "$T/w-head/file" "$T/w-merge/file"
  cmp "$T/w-head/root/proofs/new.lean" "$T/w-merge/root/proofs/new.lean"
  cmp "$T/w-head/diff.txt" "$T/w-merge/diff.txt"
)
# a pull request that got its merge ref, or whose head moved, leaves the head path
g update-ref refs/pull/101/merge "$M101"
[[ $(shard "$owner") == "101 $(H 101) $M101" ]]
g update-ref -d refs/pull/101/merge
H101=$(H 101); g update-ref refs/pull/101/head "$(H 103)"; [[ -z $(shard "$owner") ]]; g update-ref refs/pull/101/head "$H101"
# switched off on main: the shard lists only pull requests with a merge ref
g rm -q .github/batch-head-routes; g commit -qm off; [[ -z $(shard "$owner") ]]
! grep -q "^101 " "$T/s$owner-bc/open.txt"; g reset -q --hard "$MAIN"

# --- the merger: verdict_one.sh's one-file re-check from the head -----------------------------------------------------
source <(sed -n '/^main_graph() {/,/^}/p; /^head_files() {/,/^}/p' "$repo/tools/verdict_one.sh")
merger() {  # $1 pr: prints files.json, or fails
  local work="$T/merger/work_1"; rm -rf "$T/merger"; mkdir -p "$work"
  git clone -q --depth 1 "file://$src" "$work/base"; cp -r "$work/base" "$T/merger/base"
  ( cd "$work"; export GITHUB_WORKSPACE="$T/merger" PR=$1 HEAD_SHA; HEAD_SHA=$(H "$1"); head_files && cat files.json )
}
[[ $(merger 101) == '[{"filename": "proofs/new.lean", "status": "added"}]' ]]
for pr in 102 103 104 105 106 107 108 109; do ! merger "$pr" > /dev/null 2>&1 || { echo "merger described #$pr"; exit 1; }; done
echo "batch heads: census listing, describe, cache and re-check against main; owner-only fetch, the same prepare as the merge; merger re-check; every fallback passed."
