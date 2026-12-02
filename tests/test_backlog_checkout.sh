#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export REPO=test/backlog GH_TOKEN=offline BACKLOG_MIN_BUDGET=800
export BACKLOG_TEST_MERGES="$scratch/merges"
mkdir -p "$scratch/bin"
export PATH="$scratch/bin:$PATH"

cat > "$scratch/bin/gh" <<'SH'
#!/usr/bin/env bash
set -eu
case "$*" in
  'api --paginate repos/test/backlog/issues?'*) printf '1\n2\n' ;;
  'api rate_limit --jq .resources.core.remaining') echo 1000 ;;
  'api repos/test/backlog/pulls/1'|'api repos/test/backlog/pulls/2')
    printf '{"state":"open","title":"proof","base":{"ref":"main"},"head":{"sha":"head-%s"},"labels":[{"name":"needs-human-review"}]}\n' "${2##*/}"
    ;;
  'api repos/test/backlog/pulls/'*'/files')
    echo '[{"status":"added","filename":"proofs/example.lean"}]'
    ;;
  'api repos/test/backlog/actions/runs?head_sha=head-'*) echo 123 ;;
  'run download 123 --repo test/backlog -n verdict -D art')
    mkdir -p art
    echo '{"verdict":"accepted"}' > art/verdict.json
    ;;
  'api -H Accept: application/vnd.github.raw+json repos/test/backlog/contents/proofs/example.lean?ref=main')
    echo 'gh: Not Found (HTTP 404)' >&2
    exit 1
    ;;
  'api repos/test/backlog/contents/proofs/example.lean?ref=head-'*)
    printf 'theorem example : True := trivial\n' | base64
    ;;
  'pr merge 1 --repo test/backlog --squash --match-head-commit head-1'|\
  'pr merge 2 --repo test/backlog --squash --match-head-commit head-2')
    echo "$3" >> "$BACKLOG_TEST_MERGES"
    ;;
  'pr comment '*|'pr edit '*) : ;;
  *) echo "unexpected GitHub call: $*" >&2; exit 1 ;;
esac
SH
chmod +x "$scratch/bin/gh"

make_pass() {
  local pass=$1
  mkdir -p "$pass/base/tools"
  cp "$repo"/tools/{backlog_pass.sh,flagged_hold.sh,merger_spacing.sh} "$pass/base/tools/"
  cat > "$pass/base/tools/lint.py" <<'PY'
import os
import sys
import time
from pathlib import Path

assert Path(sys.argv[1]).read_text() == "theorem example : True := trivial\n"
if os.environ.get("BACKLOG_TEST_TIMEOUT"):
    Path(os.environ["BACKLOG_TEST_TIMEOUT"]).touch()
    time.sleep(30)
print('{"type":"proof","kind":"open"}')
PY
  printf 'exit 0\n' > "$pass/base/tools/credit.sh"
}

run_pass() {
  local pass=$1
  shift
  (cd "$pass" && "$@" bash base/tools/backlog_pass.sh)
}

single="$scratch/single"
make_pass "$single"
run_pass "$single" env LANES=1 BACKLOG_REUSE_BASE=1 > "$single/log"
grep -q 'backlog batch: reusing private checkout' "$single/log"
grep -q 'done: 2 looked at (lane 0)' "$single/log"
[[ $(readlink "$single/lane_0/base") == ../base ]]
[[ ! -e "$single/base/proofs/example.lean" ]]
printf '1\n2\n' | cmp - "$BACKLOG_TEST_MERGES"

parallel="$scratch/parallel"
make_pass "$parallel"
: > "$BACKLOG_TEST_MERGES"
run_pass "$parallel" env LANES=2 BACKLOG_REUSE_BASE=1 > "$parallel/log"
for lane in lane_0 lane_1; do
  [[ -d "$parallel/$lane/base" && ! -L "$parallel/$lane/base" ]]
done
[[ ! -e "$parallel/base/proofs" ]]
printf '1\n2\n' | cmp - <(sort "$BACKLOG_TEST_MERGES")

broken="$scratch/broken"
make_pass "$broken"
rm "$broken/base/tools/lint.py"
: > "$BACKLOG_TEST_MERGES"
if run_pass "$broken" env LANES=1 BACKLOG_REUSE_BASE=1 > "$broken/log" 2>&1; then
  echo 'expected checkout setup failure' >&2
  exit 1
fi
grep -q 'backlog batch: failed to prepare lane' "$broken/log"
[[ ! -s "$BACKLOG_TEST_MERGES" ]]

retry="$scratch/retry"
make_pass "$retry"
status=0
run_pass "$retry" env LANES=1 BACKLOG_REUSE_BASE=1 BACKLOG_TEST_TIMEOUT="$scratch/lint-started" \
  timeout -k 2 5 > "$scratch/timeout-log" 2>&1 || status=$?
[[ $status == 124 && -e "$scratch/lint-started" && ! -s "$BACKLOG_TEST_MERGES" ]]
# The merger removes the interrupted pass directory before taking its next snapshot.
rm -rf "$retry"
make_pass "$retry"
run_pass "$retry" env LANES=1 BACKLOG_REUSE_BASE=1 > "$retry/log"
grep -q 'done: 2 looked at (lane 0)' "$retry/log"
printf '1\n2\n' | cmp - "$BACKLOG_TEST_MERGES"

echo 'Backlog checkout reuse, multi-lane isolation, setup failure, and timeout recovery passed.'
