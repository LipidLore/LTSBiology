#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d); trap 'rm -rf -- "$work"' EXIT
cd "$work"
source "$repo/tools/gh_get.sh"
export GH_GET_PAUSE=0

gh() {
  local next
  next=$(head -n 1 outcomes)
  tail -n +2 outcomes > outcomes.next; mv outcomes.next outcomes
  printf '%s\n' "$2" >> calls
  case $next in
    ok) printf '{"number":7,"state":"open"}\n' ;;
    wrong) printf '{"message":"please retry"}\n' ;;
    multiple) printf '{"state":"open"}\n{"state":"open"}\n' ;;
    truncated) printf '{"state":' ;;
    timeout) return 124 ;;
    *[0-9]*) printf 'gh: HTTP %s\n' "$next" >&2; return 1 ;;
    *) return 1 ;;
  esac
}
export -f gh

run() {
  local want=$1 attempts=$2 result=0
  shift 2
  printf '%s\n' "$@" > outcomes
  : > calls; rm -f -- out.json
  gh_get repos/o/r/pulls/7 out.json '.state == "open"' 2> err.txt || result=$?
  [[ $result == "$want" && $(awk 'END {print NR}' calls) == "$attempts" ]]
  ! compgen -G 'out.json.part.*' >/dev/null
  if (( want == 0 )); then
    [[ $(jq -r .state out.json) == open ]]
  else
    [[ ! -e out.json && -s err.txt ]]
  fi
}

run 0 3 502 502 ok
run 0 2 truncated ok
run 0 2 wrong ok
run 0 2 multiple ok
run 0 2 timeout ok
run 0 2 408 ok
run 1 1 401 ok
run 1 1 403 ok
run 1 1 404 ok; grep -q 'HTTP 404' err.txt
run 1 1 429 ok
run 1 3 502 503 502 ok; grep -q 'HTTP 502' err.txt

# Exercise the actual worker's REST fallback and gone-PR checks.
mkdir artifact
echo 7 > artifact/pr.txt
export REPO=o/r OMA_GONE_DIR="$work/gone" OMA_GONE_AFTER=600
unset GITHUB_WORKSPACE
printf '%s\n' wrong wrong wrong > outcomes; : > calls
if bash "$repo/tools/verdict_one.sh" > worker.log 2>&1; then
  echo 'Invalid metadata must leave the worker eligible for retry' >&2
  exit 1
fi
[[ $(awk 'END {print NR}' calls) == 3 ]]
grep -q 'unexpected JSON' worker.log

gh() {
  printf '%s\n' "$2" >> calls
  case $2 in
    repos/o/r) printf 'o/r\n' ;;
    repos/o/r/issues/7)
      if [[ -e transient-issue ]]; then echo 'gh: HTTP 502' >&2; return 1; fi
      echo 'gh: HTTP 404' >&2; return 1 ;;
    repos/o/r/pulls/7) echo 'gh: HTTP 404' >&2; return 1 ;;
    *) return 1 ;;
  esac
}
export -f gh
# a first 404 is only noted (tests/test_merger_gone.sh); one seen over OMA_GONE_AFTER ago is confirmed on issues
: > calls
if bash "$repo/tools/verdict_one.sh" > worker.log 2>&1; then
  echo 'A first 404 must leave the worker eligible for retry' >&2
  exit 1
fi
[[ -s gone/7 && $(awk 'END {print NR}' calls) == 1 ]]
echo $(( $(date -u +%s) - 700 )) > gone/7
: > calls
bash "$repo/tools/verdict_one.sh" > worker.log 2>&1
grep -q 'skip: pull request #7 not found' worker.log
[[ $(grep -c 'repos/o/r/pulls/7' calls) == 1 && $(grep -c 'repos/o/r/issues/7' calls) == 1 ]]
echo $(( $(date -u +%s) - 700 )) > gone/7
touch transient-issue
if bash "$repo/tools/verdict_one.sh" > worker.log 2>&1; then
  echo 'A transient issue read must leave the worker eligible for retry' >&2
  exit 1
fi
! grep -q 'skip: pull request' worker.log
echo 'Passed GitHub read retry, response validation and gone-PR checks.'
