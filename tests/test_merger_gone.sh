#!/usr/bin/env bash
# A pull request is taken for gone (deleted: dropped like a closed one, its head marked done, no verdict) only on two
# 404 sightings at least OMA_GONE_AFTER apart, the second one confirmed by issues/<n> while the repository answers
# (tools/verdict_one.sh, pull_request_gone). A burst of 404s while GitHub is degraded leaves the row for a retry, and
# the merger (tools/merger_loop.sh verdict) starts no worker for that number until the wait is over.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d); trap 'rm -rf -- "$work"' EXIT
cd "$work"
export GH_GET_PAUSE=0 REPO=o/r OMA_GONE_DIR="$work/gone" OMA_GONE_AFTER=600
unset GITHUB_WORKSPACE
mkdir artifact; echo 7 > artifact/pr.txt

# Fake gh: pulls/7 answers from the file "pulls" (404 by default), issues/7 from "issues", the repository from "name".
gh() {
  local path=$2
  printf '%s\n' "$path" >> "$GH_CALLS"
  case $path in
    repos/o/r) cat name ;;
    repos/o/r/issues/7) printf 'gh: HTTP %s\n' "$(cat issues)" >&2; return 1 ;;
    repos/o/r/pulls/7)
      if [[ $(cat pulls) == closed ]]; then printf '{"state":"closed","number":7}\n'; return 0; fi
      printf 'gh: HTTP %s\n' "$(cat pulls)" >&2; return 1 ;;
    *) return 1 ;;
  esac
}
export -f gh
export GH_CALLS="$work/calls"
worker() {  # $1 expected exit code
  local rc=0
  : > calls
  bash "$repo/tools/verdict_one.sh" > worker.log 2>&1 || rc=$?
  [[ $rc == "$1" ]] || { echo "verdict_one.sh exited $rc, expected $1" >&2; cat worker.log >&2; exit 1; }
}
calls_to() { grep -cx "$1" calls || true; }
now() { date -u +%s; }
echo 404 > pulls; echo 404 > issues; echo o/r > name

# 1. First 404: no extra read, the sighting is saved, the row stays for a retry.
worker 1
[[ $(calls_to repos/o/r/pulls/7) == 1 && $(calls_to repos/o/r) == 0 && $(calls_to repos/o/r/issues/7) == 0 ]]
first=$(cat gone/7); [[ $first =~ ^[1-9][0-9]{9}$ ]]
grep -q 'first sighting' worker.log
if grep -q 'skip: pull request' worker.log; then echo 'unexpected gone verdict' >&2; exit 1; fi

# 2. 404 again soon after (a degraded GitHub answering 404 for minutes): still no extra read, first sighting kept.
worker 1
[[ $(calls_to repos/o/r) == 0 && $(calls_to repos/o/r/issues/7) == 0 && $(cat gone/7) == "$first" ]]
grep -q 'too soon to confirm' worker.log

# 3. The second sighting is late enough but issues/7 fails transiently: not gone, sighting kept.
echo $(( $(now) - 700 )) > gone/7; echo 502 > issues
worker 1
[[ $(calls_to repos/o/r/issues/7) == 1 && -s gone/7 ]]
if grep -q 'skip: pull request' worker.log; then echo 'unexpected gone verdict' >&2; exit 1; fi

# 4. The repository itself does not answer as itself: not gone.
echo 404 > issues; echo other/repo > name
worker 1
[[ $(calls_to repos/o/r/issues/7) == 0 && -s gone/7 ]]
echo o/r > name

# 5. Late enough, issues/7 404 as well, the repository answers: gone, the sighting is cleared. Three reads in all.
worker 0
grep -q 'skip: pull request #7 not found' worker.log
[[ $(awk 'END {print NR}' calls) == 3 && ! -e gone/7 ]]

# 6. A sighting older than 6 hours starts over instead of confirming.
echo $(( $(now) - 30000 )) > gone/7
worker 1
[[ $(calls_to repos/o/r/issues/7) == 0 && $(cat gone/7) -gt $(( $(now) - 60 )) ]]

# 7. A sighting dated in the future or not a timestamp starts over too.
echo $(( $(now) + 5000 )) > gone/7; worker 1; [[ $(calls_to repos/o/r/issues/7) == 0 && $(cat gone/7) -le $(now) ]]
echo 'junk' > gone/7; worker 1; [[ $(calls_to repos/o/r/issues/7) == 0 && $(cat gone/7) =~ ^[1-9][0-9]{9}$ ]]

# 8. A pull request that reads again (it was a transient 404) forgets its sighting.
echo closed > pulls
worker 0
[[ ! -e gone/7 ]]

# 9. Other failures never write a sighting.
echo 502 > pulls
worker 1
[[ ! -e gone/7 ]]

# The merger: no worker for a number whose first sighting is younger than OMA_GONE_AFTER; kept for a retry.
eval "$(sed -n '/^verdict() {/,/^}/p' "$repo/tools/merger_loop.sh")"
ROOT="$work/m"; B="$ROOT/base_1"
mkdir -p "$ROOT/done" "$ROOT/gone-prs" "$B/tools"
cat > "$B/tools/verdict_one.sh" <<'SH'
printf '%s\n' "$OMA_GONE_DIR" >> "$MARK"
SH
export MARK="$ROOT/runs"; : > "$MARK"
sha=$(printf '%040x' 7)
row() {  # $1 batch row id
  mkdir -p "$ROOT/batch/$1"; echo 7 > "$ROOT/batch/$1/pr.txt"; echo '{"verdict":"accepted"}' > "$ROOT/batch/$1/verdict.json"
  touch "$ROOT/done/$1.3"; ORDER_RETRY=0
  verdict "$1" "$sha" 3 "https://example.invalid/run" 0 1 success "batch #7" batch > /dev/null
}
echo $(( $(now) - 60 )) > "$ROOT/gone-prs/7"
row r1
[[ ! -s $MARK && $ORDER_RETRY == 1 && ! -e "$ROOT/done/pr.7.$sha" ]]
grep -q '#7 run r1.3: answered 404 [0-9]*s ago, read again after 600s, no verdict yet' "$ROOT/vlog.txt"
# once the wait is over the worker runs, told where the sightings are kept
echo $(( $(now) - 700 )) > "$ROOT/gone-prs/7"
row r2
[[ $(cat "$MARK") == "$ROOT/gone-prs" ]]
# a sighting that is not a timestamp never holds a row
: > "$MARK"; rm -f "$ROOT/done/pr.7.$sha"; echo '../x' > "$ROOT/gone-prs/7"
row r3
[[ -s $MARK ]]
echo 'Verified gone pull requests: two 404 sightings apart, confirmed on issues, no worker in between.'
