#!/usr/bin/env bash
# tools/merger_batch_dispatch.sh: the merger asks for a batch-check run only when none is queued or running and the
# last one started more than 30 minutes ago; API errors and refusals never dispatch twice or stop the loop.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
cat > "$T/gh" <<'EOF'
#!/usr/bin/env bash
# fake gh: GET answers $T/runs.json through --jq, POST records the dispatch
[[ $1 == api ]] || exit 9; shift
if [[ $1 == -X ]]; then echo "$*" >> "$FAKE_DIR/posts"; exit "${FAKE_POST_RC:-0}"; fi
[[ -e $FAKE_DIR/fail ]] && exit 1
url=$1; shift; [[ $1 == --jq ]] || exit 9
[[ $url == repos/owner/repo/actions/workflows/batch-check.yml/runs?per_page=20 ]] || exit 9
jq -r "$2" "$FAKE_DIR/runs.json"
EOF
chmod +x "$T/gh"
export GH_BIN="$T/gh" GH_TOKEN_BASE=x REPO=owner/repo FAKE_DIR=$T
source "$repo/tools/merger_batch_dispatch.sh"
now=$(date -u +%s)
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }
runs() {  # status:created_offset:started_offset ...
  local a=() s c st
  for r in "$@"; do IFS=: read -r s c st <<< "$r"
    a+=("{\"status\":\"$s\",\"created_at\":\"$(iso $((now - c)))\",\"run_started_at\":\"$(iso $((now - st)))\"}"); done
  local IFS=,; echo "{\"workflow_runs\":[${a[*]}]}" > "$T/runs.json"
}
posts() { [[ -e $T/posts ]] && wc -l < "$T/posts" || echo 0; }

# last run started 40 min ago, completed: dispatch
runs completed:2500:2400 completed:5000:4900
out=$(request_batch_check "$now"); [[ $out == *"batch-check requested (last run started 40 min ago)"* ]]
[[ $(posts) == 1 ]] && grep -q 'batch-check.yml/dispatches -f ref=main' "$T/posts"
# started 20 min ago: nothing
runs completed:1300:1200
out=$(request_batch_check "$now"); [[ -z $out && $(posts) == 1 ]]
# one in progress (started an hour ago), or queued: busy
runs in_progress:3700:3600 completed:9000:8900
out=$(request_batch_check "$now"); [[ -z $out && $(posts) == 1 ]]
runs queued:600:600 completed:9000:8900
out=$(request_batch_check "$now"); [[ -z $out && $(posts) == 1 ]]
# a run "queued" for over 4 hours with no job does not block
runs queued:20000:20000 completed:21000:20900
out=$(request_batch_check "$now"); [[ $out == *requested* && $(posts) == 2 ]]
# no run at all: dispatch
echo '{"workflow_runs":[]}' > "$T/runs.json"
out=$(request_batch_check "$now"); [[ $out == *requested* && $(posts) == 3 ]]
# the API fails: no dispatch, no error
runs completed:9000:8900; touch "$T/fail"
out=$(request_batch_check "$now"); [[ -z $out && $(posts) == 3 ]]; rm "$T/fail"
# a refused dispatch is reported, and the function still succeeds
out=$(FAKE_POST_RC=1 request_batch_check "$now"); [[ $out == *"request refused"* && $(posts) == 4 ]]
echo "batch-check dispatch: gap, busy, stale queued run, empty list, API failure and refusal passed."
