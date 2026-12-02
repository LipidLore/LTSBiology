#!/usr/bin/env bash
# A checked review still completes through the ordinary writer in shadow mode.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export ROOT="$fixture" GITHUB_WORKSPACE="$fixture" REPO=fixture/repository
export MERGER_V2=1 MERGER_V3=1 OMA_ORDER_MODE=use
cd "$fixture"
mkdir -p base_1/{tools,data,statements,reductions,content/proposals} base/.github done spool remerge batch/b19-check
cp "$repo"/tools/{verdict_one.sh,gh_get.sh,writer_admission.py,merger_turn.py,merger_spacing.sh,lint.py} base_1/tools/
: > base_1/tools/merge_by_git
cat > base_1/tools/git_merge.sh <<'SCRIPT'
printf '%s %s %s %s\n' "$PR" "$HEAD_SHA" "$FPATH" "$MODE" >> "$ROOT/merged.txt"
printf '%040d\n' 1
SCRIPT
cat > base_1/tools/credit.sh <<'SCRIPT'
printf '%s\n' "$1" >> "$ROOT/credited.txt"
SCRIPT
printf '{"problems":[{"id":"exact","kind":"known","module":"Example","decl":"Example.target"}]}\n' > base_1/data/catalog.json
touch base_1/{statements,reductions,content/proposals}/.keep
git init -q -b main base_1
git -C base_1 config user.name 'Merger shadow fixture'
git -C base_1 config user.email 'fixture@example.invalid'
git -C base_1 add .
git -C base_1 commit -qm 'fixture main'
main=$(git -C base_1 rev-parse HEAD)
git -C base_1 switch -qc submission
mkdir base_1/proofs
printf 'import Example\n\ntheorem OMA.solution : type_of%% @Example.target := by\n  exact?\n' > base_1/proofs/exact.lean
git -C base_1 add proofs/exact.lean
git -C base_1 commit -qm 'fixture submission'
head=$(git -C base_1 rev-parse HEAD)
tree=$(git -C base_1 rev-parse 'HEAD^{tree}')
merge=$(git -C base_1 commit-tree "$tree" -p "$main" -p "$head" -m 'fixture merge ref')
git init -q --bare remote.git
git -C base_1 remote add origin "file://$fixture/remote.git"
git -C base_1 push -q origin "$main:refs/heads/main" "$merge:refs/pull/19/merge"
git -C base_1 switch -q main
printf '19\n' > batch/b19-check/pr.txt
printf '{"verdict":"accepted"}\n' > batch/b19-check/verdict.json
printf 'shadow 1 4102444800\n' > base/.github/merger-dedicated-writer
printf '{"number":19,"draft":false,"state":"open","base":{"ref":"main"},"head":{"sha":"%s"},"title":"Fixture submission","labels":[]}\n' "$head" > pr.json
# A psql invocation would have changed the shadow mode's behavior.
mkdir bin
printf '#!/bin/sh\ntouch "$ROOT/used-database"\nexit 1\n' > bin/psql
chmod +x bin/psql
export PATH="$fixture/bin:$PATH"
gh() {
  [[ $# == 2 && $1 == api && $2 == repos/fixture/repository/pulls/19 ]] || return 1
  cat "$ROOT/pr.json"
}
export -f gh
sed -n '/^verdict() {/,/^}/p' "$repo/tools/merger_loop.sh" > worker.sh
source worker.sh
source "$repo/tools/merger_order.sh"
ORDER_DIR=""; ORDER_SEQ=0; ORDER_ROWS="$ROOT/review-rows"
row=$(printf 'b19-check\t%s\t3\turl\ttime\tsuccess\tbatch #19\tbatch' "$head")
reserve_merger_turn "$row" b19-check.3
touch done/b19-check.3
(set +e; ordered_verdict b19-check "$head" 3 url 0 1 success 'batch #19' batch) & worker=$!
exec {ORDER_FD}>&-
wait "$worker"
grep -q 'admissionshadow=' vlog.txt
[[ -f done/pr.19.$head && ! -e "$ORDER_ROWS/b19-check.3" && ! -e used-database ]]
[[ $(cat merged.txt) == "19 $head proofs/exact.lean new" && $(cat credited.txt) == 19 ]]
# If the store input cannot be built, the same accepted worker still completes.
rm "done/pr.19.$head" merged.txt credited.txt
printf 'raise SystemExit(1)\n' > base_1/tools/writer_admission.py
reserve_merger_turn "$row" b19-check.3
(set +e; ordered_verdict b19-check "$head" 3 url 0 1 success 'batch #19' batch) & worker=$!
exec {ORDER_FD}>&-
wait "$worker"
grep -q 'admissiondeferred=' vlog.txt
[[ -f done/pr.19.$head && ! -e "$ORDER_ROWS/b19-check.3" && ! -e used-database ]]
[[ $(cat merged.txt) == "19 $head proofs/exact.lean new" && $(cat credited.txt) == 19 ]]
echo 'Successful and deferred shadow admission preserved the ordinary writer and exact-head credit path.'

# The pilot keeps the run and same-file claim through an ambiguous store reply.
# A successful acknowledgement frees the worker without creating a receipt.
if [[ ${OMA_TEST_HANDOFF_DB:-0} == 1 ]]; then
  rm "done/pr.19.$head" merged.txt credited.txt "$ROOT/used-database" 2>/dev/null || true
  cp "$repo/tools/writer_admission.py" base_1/tools/
  export OMA_DEDICATED_WRITER_STORE=1
  export REAL_PSQL
  # Resolve the real client after the shadow test's deliberately failing shim.
  export PATH=${PATH#"$fixture/bin:"}
  REAL_PSQL=$(type -P psql)
  cat > bin/psql <<'SCRIPT'
#!/usr/bin/env bash
query=$(cat)
if [[ $query == *'merger_handoff.offer'* && ! -f "$ROOT/reply-lost" ]]; then
  "$REAL_PSQL" "$@" <<< "$query" >/dev/null || exit 1
  touch "$ROOT/reply-lost"
  exit 1
fi
exec "$REAL_PSQL" "$@" <<< "$query"
SCRIPT
  chmod +x bin/psql
  export PATH="$fixture/bin:$PATH"
  echo 'use 1 4102444800' > base/.github/merger-dedicated-writer
  echo 4102444800 > writer-publisher-ready
  touch writer-has-claims
  "$REAL_PSQL" -XAtq -c "select merger_handoff.admission(to_timestamp(4102444800))" >/dev/null
  reserve_merger_turn "$row" b19-check.3
  (set +e; ordered_verdict b19-check "$head" 3 url 0 1 success 'batch #19' batch) & worker=$!
  exec {ORDER_FD}>&-
  wait "$worker"
  [[ -f reply-lost && -s "$ORDER_ROWS/b19-check.3" && -s writer-turns/b19-check.3 ]]
  [[ ! -e done/pr.19.$head && ! -e merged.txt && ! -e credited.txt ]]
  reserve_merger_turn "$row" b19-check.3
  (set +e; ordered_verdict b19-check "$head" 3 url 0 1 success 'batch #19' batch) & worker=$!
  exec {ORDER_FD}>&-
  wait "$worker"
  [[ -s "$ORDER_ROWS/b19-check.3" && -s writer-turns/b19-check.3 && ! -e done/pr.19.$head ]]
  [[ $("$REAL_PSQL" -XAtq -c 'select count(*) from merger_handoff.waiting()') == 1 ]]
  echo 'The real worker preserved its row and same-file claim after an ambiguous durable offer.'
fi
