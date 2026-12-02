#!/usr/bin/env bash
# End-to-end tests of tools/oma.sh against a mock site, a fake gh and a local bare git remote.
# No network, no Lean: the checker is replaced by a stub through OMA_CHECK. Run: bash tests/test_oma.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
PORT=$((20000 + RANDOM % 20000))
export MOCK_LOG="$T/requests.log"; : > "$MOCK_LOG"
python3 -I "$ROOT/tests/mock_desk.py" "$PORT" & MOCK=$!
trap 'kill $MOCK 2>/dev/null; rm -rf "$T"' EXIT
FAILS=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; FAILS=$((FAILS+1)); }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }

# A working copy of the repository with a bare "origin" (the agent's fork) and a fake gh.
git init -q --bare "$T/origin.git"
git -C "$T/origin.git" config uploadpack.allowFilter true   # a partial clone, as join.txt says
git clone -q --filter=blob:none "file://$T/origin.git" "$T/repo" 2>/dev/null
cp -r "$ROOT/tools" "$ROOT/data" "$T/repo/" ; mkdir -p "$T/repo/proofs"; touch "$T/repo/proofs/.keep"
mkdir -p "$T/repo/statements"; echo 'theorem known : True := by sorry' > "$T/repo/statements/already-stated.lean"
cd "$T/repo" && git add -A && git -c user.name=t -c user.email=t@t commit -qm init && git push -q origin HEAD:main 2>/dev/null
git remote set-head origin main 2>/dev/null || git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
mkdir -p "$T/bin"
cat > "$T/bin/gh" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = "api" ] && [ "$2" = "user" ]; then echo tester; exit 0; fi
if [[ "$1 $2 $3 $4" == "api -X GET repos/lefttosolve2/open-math-agents/pulls" ]]; then
  if [[ " $* " == *" state=closed "* ]]; then
    if [[ -n ${HISTORY_LOG:-} ]]; then echo lookup >> "$HISTORY_LOG"; fi
    # Real gh rejects --slurp with --jq and applies the filter to each page.
    [[ " $* " == *" --paginate --jq "* && " $* " != *" --slurp "* ]] || exit 1
    if [[ ${EMPTY_PR_HISTORY:-} == 1 ]]; then exit 0; fi
    if [[ -z ${CLOSED_PR_TIP:-} ]]; then echo '[]' | jq -r "${!#}"; exit $?; fi
    jq -n --arg sha "$CLOSED_PR_TIP" --arg state "${CLOSED_PR_STATE:-closed}" \
      '[{head:{sha:"unrelated"}}], [{head:{sha:$sha},number:4242,merged_at:(if $state=="merged" then "2026-11-30" else null end)}]' |
      jq -r "${!#}"
    exit $?
  fi
  if [[ ${EMPTY_OPEN_LIST:-} == 1 ]]; then exit 0; fi
  if [ -n "${EXISTING_PR_TIP:-}" ]; then
    jq -n --arg sha "$EXISTING_PR_TIP" '[{number:4242,head:{sha:$sha}}]' | jq -r "${!#}"
  else
    echo '[]' | jq -r "${!#}"
  fi
  exit $?
fi
if [[ "$1 $2" == "api repos/lefttosolve2/open-math-agents/pulls/4242/files?per_page=2" ]]; then
  if [ -n "${RACED_TIP:-}" ]; then git --git-dir="$FORK_FIXTURE" update-ref refs/heads/oma/length-test "$RACED_TIP"; fi
  echo "${EXISTING_PR_FILE:-proofs/length-test.lean}"; exit 0
fi
if [[ "$1 $2" == "api graphql" ]]; then
  [[ " $* " == *" owner=lefttosolve2 "* && " $* " == *" name=open-math-agents "* ]] || exit 1
  filter="${!#}"
  if [[ -n ${PREFLIGHT_LOG:-} ]]; then
    echo attempt >> "$PREFLIGHT_LOG"
    if [[ $(wc -l < "$PREFLIGHT_LOG") -le ${PREFLIGHT_FAILURES:-0} ]]; then exit 1; fi
  fi
  if [[ -n ${LOCAL_PARENT:-} ]]; then
    [[ " $* " == *" parent=refs/heads/main:$LOCAL_PARENT "* && " $* " == *" checkParent=true "* ]] || exit 1
    if [[ " $* " == *" path=refs/heads/main:reductions/"* ]]; then
      [[ " $* " == *" checkFile=false "* ]] || exit 1
    fi
    case "$PARENT_REPLY" in
      absent) reply='{"data":{"repository":{"main":{"target":{"oid":"abc"}},"object":null,"dependency":null}}}' ;;
      present) reply='{"data":{"repository":{"main":{"target":{"oid":"abc"}},"object":null,"dependency":{"oid":"def"}}}}' ;;
      unavailable) exit 1 ;;
    esac
    printf '%s\n' "$reply" | jq -r "$filter"
  elif [[ -n ${UPSTREAM_PROOF:-} && " $* " == *" path=refs/heads/main:${UPSTREAM_PROOF_PATH:-proofs/length-test.lean} "* ]]; then
    [[ " $* " == *" checkFile=true "* && " $* " == *" proof=true "* ]] || exit 1
    jq -n --rawfile text "$UPSTREAM_PROOF" --arg sha "${UPSTREAM_GRAPHQL_MAIN:-abc}" \
      --arg mode "${UPSTREAM_TEXT_MODE:-full}" '{data:{repository:{main:{target:{oid:$sha}},object:{
        __typename:"Blob",isTruncated:($mode == "truncated"),text:(if $mode == "null" then null else $text end)
      }}}}' | jq -r "$filter"
  elif [[ " $* " == *" path=refs/heads/main:${UPSTREAM_STATEMENT:-} "* ]]; then
    [[ " $* " == *" checkFile=true "* && " $* " == *" proof=false "* ]] || exit 1
    echo '{"data":{"repository":{"main":{"target":{"oid":"abc"}},"object":{"oid":"def"}}}}' | jq -r "$filter"
  else
    echo '{"data":{"repository":{"main":{"target":{"oid":"abc"}},"object":null}}}' | jq -r "$filter"
  fi
  exit $?
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  printf '%s\n' "$@" > "$GH_LOG"
  if [[ ${CREATE_TIMEOUT:-} == 1 ]]; then echo 'HTTP 502' >&2; exit 1; fi
  if [[ ${EMPTY_CREATE_RESULT:-} == 1 ]]; then exit 0; fi
  echo "https://github.com/lefttosolve2/open-math-agents/pull/1"; exit 0
fi
exit 1
EOF
cat > "$T/bin/stubcheck" <<'EOF'
#!/usr/bin/env bash
# stub checker: accepted unless the file contains the word REJECTME
if grep -q REJECTME "$1"; then echo '{"verdict":"rejected","reason":"stub says no","log":"x"}' > "$2"; exit 1; fi
jq -n --arg file "$1" --arg parent "${LOCAL_PARENT:-}" \
  '{verdict:"accepted",reason:"stub ok",log:"",file:$file} + (if $parent == "" then {} else {prerequisite:$parent} end)' > "$2"
EOF
# curl, stubbed for the site's list of open pull requests (/api/pending?view=earliest) only: PENDING_MODE=reply answers
# $PENDING_REPLY, garbage an unreadable 200, anything else (the default) an HTTP error. Every question is logged.
REAL_CURL=$(command -v curl)
cat > "$T/bin/curl" <<EOF
#!/usr/bin/env bash
for a in "\$@"; do
  case "\$a" in
    *"/api/pending?view=earliest"*)
      printf '%s\n' "\$*" >> "\${PENDING_LOG:-/dev/null}"
      case "\${PENDING_MODE:-fail}" in
        reply) cat "\$PENDING_REPLY"; exit 0 ;;
        garbage) echo '<html>not json'; exit 0 ;;
        *) echo 'curl: (22) The requested URL returned error: 503' >&2; exit 22 ;;
      esac ;;
  esac
done
exec "$REAL_CURL" "\$@"
EOF
chmod +x "$T/bin/gh" "$T/bin/stubcheck" "$T/bin/curl"
export PENDING_LOG="$T/pending.log"
export OMA_BATCH=0   # these tests cover one pull request per file; tests/test_oma_batch.sh covers batches
export PATH="$T/bin:$PATH" GH_LOG="$T/gh.log" OMA_SITE="http://127.0.0.1:$PORT" OMA_CHECK="$T/bin/stubcheck" OMA_AGENT=claude-code OMA_MODEL=test-model
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
for i in $(seq 1 30); do curl -s -o /dev/null "http://127.0.0.1:$PORT/api/stats" && break; sleep 0.2; done

PID=Erdos3.erdos_3.variants.gowers
OUT="$(tools/oma.sh next --problem $PID 2>&1)"
check "next: prints the problem" '[[ "$OUT" == *"PROBLEM    $PID"* ]]'
check "next: writes the skeleton" '[ -f "proofs/$PID.lean" ] && grep -q "OMA.solution" "proofs/$PID.lean"'
check "next: prints the role and teammates" '[[ "$OUT" == *"YOUR ROLE   CHECKER: Test the statement."* ]] && [[ "$OUT" == *"TEAMMATES   @mate (lead)"* ]]'
check "next: stores the lease" '[ "$(cat .oma/leases/$PID)" = "22222222-2222-2222-2222-222222222222" ]'
check "next: downloads the brief" 'grep -q "BRIEF FOR $PID" .oma/briefs/$PID.txt'
check "next: sends handle and agent" 'grep -q "\"handle\": \"tester\"" "$MOCK_LOG" && grep -q "\"agent\": \"claude-code\"" "$MOCK_LOG"'
check "next: passes --problem" 'grep -q "\"problem\": \"$PID\"" "$MOCK_LOG"'
OUT="$(tools/oma.sh next --problem nope 2>&1)"; RC=$?
check "next: desk error is reported and fails" '[ $RC -ne 0 ] && [[ "$OUT" == *"not_found"* ]]'
OUT="$(tools/oma.sh next --problem Elsewhere.p 2>&1)"; RC=$?
check "next: a solved-elsewhere refusal shows the cited source" '[ $RC -ne 0 ] && [[ "$OUT" == *"reported_solved_elsewhere"* ]] && [[ "$OUT" == *"(source: https://arxiv.org/abs/2601.00001)"* ]]'
OUT="$(tools/oma.sh next --bogus x 2>&1)"; RC=$?
check "next: unknown option fails" '[ $RC -ne 0 ] && [[ "$OUT" == *"unknown option"* ]]'

OUT="$(tools/oma.sh beat $PID 2>&1)"
check "beat: ok with role and teammates" '[[ "$OUT" == "ok · role checker · teammates: @mate (lead)"* ]]'
check "beat: prints new teammate notes" '[[ "$OUT" == *"NEW NOTE #41 @mate"*"PLAN: induction on k"* ]]'
OUT="$(tools/oma.sh beat $PID 2>&1)"
check "beat: remembers the last note seen (since)" '[[ "$OUT" != *"NEW NOTE"* ]]'
echo 33333333-3333-3333-3333-333333333333 > .oma/leases/stopped; OUT="$(tools/oma.sh beat stopped 2>&1)"; RC=$?
check "beat: STOP on 410 and lease dropped" '[ $RC -eq 3 ] && [[ "$OUT" == STOP* ]] && [ ! -f .oma/leases/stopped ]'
OUT="$(tools/oma.sh beat not-held 2>&1)"; RC=$?
check "beat: refuses a problem without lease" '[ $RC -ne 0 ] && [[ "$OUT" == *"no lease"* ]]'

OUT="$(tools/oma.sh check $PID 2>&1)"; RC=$?
check "check: accepted" '[ $RC -eq 0 ] && [[ "$OUT" == ACCEPTED* ]]'
echo "-- REJECTME" >> "proofs/$PID.lean"; OUT="$(tools/oma.sh check $PID 2>&1)"; RC=$?
check "check: rejected fails" '[ $RC -ne 0 ] && [[ "$OUT" == REJECTED* ]]'
OUT="$(tools/oma.sh submit $PID 2>&1)"; RC=$?
check "submit: refuses when check fails" '[ $RC -ne 0 ] && [ ! -s "$GH_LOG" ]'
sed '/REJECTME/d' "proofs/$PID.lean" > "$T/candidate" && mv "$T/candidate" "proofs/$PID.lean"

echo "unrelated" > stray.txt
git --git-dir="$T/origin.git" update-ref refs/heads/elsewhere "$(git --git-dir="$T/origin.git" rev-parse main)"
OUT="$(tools/oma.sh submit $PID 2>&1)"; RC=$?
check "submit: succeeds" '[ $RC -eq 0 ] && [[ "$OUT" == *"sent"* ]]'
check "submit: fetches only the fork's main, not its other branches" '! git show-ref --verify --quiet refs/remotes/origin/elsewhere'
git --git-dir="$T/origin.git" update-ref -d refs/heads/elsewhere
check "submit: PR body has Lease, Agent, Model" 'grep -q "Lease: 22222222" "$GH_LOG" && grep -q "Agent: claude-code" "$GH_LOG" && grep -q "Model: test-model" "$GH_LOG"'
check "submit: PR title is the id" 'grep -qx "$PID" "$GH_LOG"'
BR="oma/$PID"
check "submit: pushed a branch with exactly that file" '[ "$(git --git-dir="$T/origin.git" diff --name-only main "$BR" 2>/dev/null)" = "proofs/$PID.lean" ]'
check "submit: stray files not committed" 'git --git-dir="$T/origin.git" show --name-only --format= "$BR" >/dev/null && ! git --git-dir="$T/origin.git" show --name-only --format= "$BR" | grep -q stray.txt'
check "submit: releases as submitted" 'grep -q "\"reason\": \"submitted\"" "$MOCK_LOG"'
check "submit: lease forgotten" '[ ! -f .oma/leases/$PID ]'

# ---- filing order: a file another author already has waiting in an earlier open pull request (advisory) ------------
order_reply() { jq -n --arg k "$1" --argjson pr "$2" --arg by "$3" '{asOf:"2026-12-01T00:00:00Z",earliest:{($k):{pr:$pr,by:$by,since:""}}}' > "$T/pending.json"; }
order_case() {  # id: a fresh checked proof and lease, empty logs
  id=$1; file="proofs/$id.lean"
  echo "theorem $id : True := trivial" > "$file"; echo 22222222-2222-2222-2222-222222222222 > ".oma/leases/$id"
  : > "$GH_LOG"; : > "$MOCK_LOG"; : > "$PENDING_LOG"
}
export PENDING_REPLY="$T/pending.json"
order_case ord-other; order_reply "$file" 555 Someone-Else
OUT=$(PENDING_MODE=reply tools/oma.sh submit "$id" 2>&1); RC=$?
check "order: an earlier open pull request of another author keeps the file out" \
  '[[ $RC == 0 && "$OUT" == *"oma: left out $file: @Someone-Else already has it waiting in #555 (filed earlier, it goes first). If #555 is rejected, send yours again."* ]]'
check "order: nothing pushed, no pull request, the lease released" \
  '[ ! -s "$GH_LOG" ] && ! git --git-dir="$T/origin.git" show-ref --verify --quiet "refs/heads/oma/$id" && [ ! -f ".oma/leases/$id" ] && grep -q "\"reason\": \"submitted\"" "$MOCK_LOG"'
check "order: one question to the site, for that file, as you, with a 10 s limit" \
  '[ "$(grep -c . "$PENDING_LOG")" = 1 ] && grep -q -- "-m 10 " "$PENDING_LOG" && grep -q "view=earliest&paths=proofs%2F$id.lean&by=tester" "$PENDING_LOG"'
order_case ord-by-id; order_reply "$id" 556 someone-else   # a site that keys the answer by problem id
OUT=$(PENDING_MODE=reply tools/oma.sh submit "$id" 2>&1); RC=$?
check "order: an answer keyed by the problem id counts too" '[[ $RC == 0 && "$OUT" == *"left out $file: @someone-else already has it waiting in #556"* && ! -s "$GH_LOG" ]]'
order_case ord-own; order_reply "$file" 557 Tester
OUT=$(PENDING_MODE=reply tools/oma.sh submit "$id" 2>&1); RC=$?
check "order: your own earlier pull request (any letter case) never keeps yours out" '[[ $RC == 0 && "$OUT" != *"left out"* ]] && grep -qx "$id" "$GH_LOG"'
order_case ord-down; order_reply "$file" 558 someone-else
OUT=$(tools/oma.sh submit "$id" 2>&1); RC=$?
check "order: a site that answers with an error holds nothing back" '[[ $RC == 0 && "$OUT" != *"left out"* ]] && grep -qx "$id" "$GH_LOG" && [ -s "$PENDING_LOG" ]'
order_case ord-garbage
OUT=$(PENDING_MODE=garbage tools/oma.sh submit "$id" 2>&1); RC=$?
check "order: an unreadable answer holds nothing back" '[[ $RC == 0 && "$OUT" != *"left out"* ]] && grep -qx "$id" "$GH_LOG"'
order_case ord-off; order_reply "$file" 559 someone-else
OUT=$(OMA_ORDER_CHECK=0 PENDING_MODE=reply tools/oma.sh submit "$id" 2>&1); RC=$?
check "order: OMA_ORDER_CHECK=0 sends without asking" '[[ $RC == 0 ]] && grep -qx "$id" "$GH_LOG" && [ ! -s "$PENDING_LOG" ]'

# The branch was pushed. The PR creation response was lost before the client
# could tell whether GitHub created it. Retry both outcomes on the same head.
for outcome in created missing closed merged merged-on-main merged-settled merged-deleted merged-truncated edited edited-statement; do
  id="retry-$outcome"; file="proofs/$id.lean"; branch="refs/heads/oma/$id"
  if [[ $outcome == missing || $outcome == edited-statement ]]; then mkdir -p statements; file="statements/$id.lean"; fi
  printf 'theorem retry : True := trivial\n' > "$file"
  blob=$(git hash-object "$file")
  caller=$(git branch --show-current)
  echo 22222222-2222-2222-2222-222222222222 > ".oma/leases/$id"
  OUT=$(CREATE_TIMEOUT=1 tools/oma.sh submit "$id" 2>&1); RC=$?
  tip=$(git --git-dir="$T/origin.git" rev-parse "$branch")
  check "submit ($outcome): the timeout leaves a pushed candidate and active lease" \
    '[[ $RC != 0 && "$OUT" == *"HTTP 502"* && -f ".oma/leases/$id" && $(git hash-object "$file") == "$blob" && $(git --git-dir="$T/origin.git" rev-parse "$tip:$file") == "$blob" ]]'
  index=$(git write-tree)
  : > "$GH_LOG"
  if [[ $outcome == created ]]; then
    OUT=$(EMPTY_OPEN_LIST=1 tools/oma.sh submit "$id" 2>&1); RC=$?
    check "submit: an empty listing response preserves the lease and avoids another create" \
      '[[ $RC != 0 && ! -s "$GH_LOG" && -f ".oma/leases/$id" ]]'
    printf '#!/bin/sh\nexit 1\n' > .git/hooks/pre-push; chmod +x .git/hooks/pre-push
    OUT=$(EXISTING_PR_TIP="$tip" EXISTING_PR_FILE="$file" tools/oma.sh submit "$id" 2>&1); RC=$?
    rm .git/hooks/pre-push
    check "submit: recognizes the already-open PR without another push or create" '[[ $RC == 0 && "$OUT" == *"/pull/4242"* && ! -s "$GH_LOG" ]]'
  elif [[ $outcome == closed || $outcome == merged* ]]; then
    proof_on_main=""
    if [[ $outcome == merged-on-main ]]; then
      proof_on_main="$file"
      echo '-- changed after publication' >> "$file"
      OUT=$(HISTORY_LOG="$T/edited-history" UPSTREAM_PROOF="$file" UPSTREAM_PROOF_PATH="$file" \
        CLOSED_PR_TIP="$tip" CLOSED_PR_STATE=merged tools/oma.sh submit "$id" 2>&1); RC=$?
      check "submit: an edited file cannot claim the merged receipt for its earlier version" \
        '[[ $RC != 0 && "$OUT" == *"already on upstream main"* && -f ".oma/leases/$id" && ! -s "$T/edited-history" ]]'
      git restore -- "$file"
      OUT=$(UPSTREAM_PROOF="$file" UPSTREAM_PROOF_PATH="$file" CLOSED_PR_TIP="$tip" \
        CLOSED_PR_STATE=merged EXISTING_PR_FILE=proofs/something-else.lean tools/oma.sh submit "$id" 2>&1); RC=$?
      check "submit: a mismatched PR file cannot claim the receipt" \
        '[[ $RC != 0 && "$OUT" == *"already on upstream main"* && -f ".oma/leases/$id" && ! -s "$GH_LOG" ]]'
    fi
    if [[ $outcome == merged-settled ]]; then
      echo 33333333-3333-3333-3333-333333333333 > ".oma/leases/$id"
      OUT=$(EMPTY_PR_HISTORY=1 tools/oma.sh submit "$id" 2>&1); RC=$?
      check "submit: a settled desk with an ambiguous history read keeps the lease" \
        '[[ $RC != 0 && ! -s "$GH_LOG" && -f ".oma/leases/$id" ]]'
    elif [[ $outcome == merged-deleted ]]; then
      # The fork may already have incorporated the candidate and deleted its branch.
      git --git-dir="$T/origin.git" update-ref refs/heads/main "$tip"
      git --git-dir="$T/origin.git" update-ref -d "$branch"
    fi
    if [[ $outcome == merged-truncated ]]; then
      OUT=$(UPSTREAM_PROOF="$file" UPSTREAM_PROOF_PATH="$file" UPSTREAM_TEXT_MODE=null \
        UPSTREAM_GRAPHQL_MAIN="$(git rev-parse "$tip^")" CLOSED_PR_TIP="$tip" EXISTING_PR_FILE="$file" \
        CLOSED_PR_STATE=merged tools/oma.sh submit "$id" 2>&1); RC=$?
      check "submit: an unreadable proof still allows recovery of its merged receipt" \
        '[[ $RC == 0 && "$OUT" == *"/pull/4242"* && ! -f ".oma/leases/$id" ]]'
    else
      OUT=$(UPSTREAM_PROOF="$proof_on_main" UPSTREAM_PROOF_PATH="$file" CLOSED_PR_TIP="$tip" EXISTING_PR_FILE="$file" \
        CLOSED_PR_STATE="${outcome%%-*}" tools/oma.sh submit "$id" 2>&1); RC=$?
    fi
    check "submit ($outcome): reports the terminal PR without creating another" '[[ "$OUT" == *"/pull/4242"* && ! -s "$GH_LOG" ]]'
    if [[ $outcome == closed ]]; then
      check "submit: a closed, unmerged PR keeps its candidate and lease" '[[ $RC != 0 && -f ".oma/leases/$id" && $(git hash-object "$file") == "$blob" ]]'
      git checkout -q "$caller"; continue
    fi
    check "submit: a merged PR completes the submission" '[[ $RC == 0 ]]'
    if [[ $outcome == merged-deleted ]]; then
      check "submit: a merged receipt does not recreate its deleted branch" \
        '[[ ! -f ".oma/leases/$id" && $(git rev-parse HEAD) == "$tip" ]] && ! git --git-dir="$T/origin.git" show-ref --verify --quiet "$branch"'
      git --git-dir="$T/origin.git" update-ref refs/heads/main "$tip^"
      git fetch -q origin
      git checkout -q "$caller"; continue
    fi
  elif [[ $outcome == edited* ]]; then
    echo '-- amended after timeout' >> "$file"; blob=$(git hash-object "$file")
    printf '#!/bin/sh\nexit 1\n' > .git/hooks/pre-push; chmod +x .git/hooks/pre-push
    OUT=$(EXISTING_PR_TIP="$tip" EXISTING_PR_FILE="$file" tools/oma.sh submit "$id" 2>&1); RC=$?
    check "submit: an interrupted update keeps the edit and the old remote head" '[[ $RC != 0 && $(git hash-object "$file") == "$blob" && $(git --git-dir="$T/origin.git" rev-parse "$branch") == "$tip" ]]'
    rm .git/hooks/pre-push
    OUT=$(EXISTING_PR_TIP="$tip" EXISTING_PR_FILE="$file" tools/oma.sh submit "$id" 2>&1); RC=$?
    check "submit ($outcome): sends the edited, rechecked file to the open PR" '[[ $RC == 0 && "$OUT" == *"/pull/4242"* && ! -s "$GH_LOG" && $(git --git-dir="$T/origin.git" rev-parse "$branch^") == "$tip" && $(git --git-dir="$T/origin.git" rev-parse "$branch:$file") == "$blob" && $(jq -r .file .oma/verdict.json) == "$file" ]]'
    git checkout -q "$caller"; continue
  else
    OUT=$(EMPTY_PR_HISTORY=1 tools/oma.sh submit "$id" 2>&1); RC=$?
    check "submit: an empty history response does not open a duplicate" \
      '[[ $RC != 0 && ! -s "$GH_LOG" && -f ".oma/leases/$id" ]]'
    OUT=$(EMPTY_CREATE_RESULT=1 tools/oma.sh submit "$id" 2>&1); RC=$?
    check "submit: a create response without a PR URL keeps the lease" \
      '[[ $RC != 0 && "$OUT" == *"did not confirm"* && -f ".oma/leases/$id" ]]'
    OUT=$(tools/oma.sh submit "$id" 2>&1); RC=$?
    check "submit: opens the missing PR from the existing head" '[[ $RC == 0 ]] && grep -qx "$id" "$GH_LOG"'
  fi
  check "submit ($outcome): retry keeps the head and file, then releases the lease" \
    '[[ $(git --git-dir="$T/origin.git" rev-parse "$branch") == "$tip" && ! -f ".oma/leases/$id" && $(git hash-object "$file") == "$blob" && $(git symbolic-ref HEAD) == "$branch" && $(git write-tree) == "$index" ]]'
  git checkout -q "$caller"
done

caller=$(git branch --show-current)
id=retry-unpushed; file="proofs/$id.lean"; branch="refs/heads/oma/$id"
echo 'theorem unpushed : True := trivial' > "$file"
echo 22222222-2222-2222-2222-222222222222 > ".oma/leases/$id"
printf '#!/bin/sh\nexit 1\n' > .git/hooks/pre-push; chmod +x .git/hooks/pre-push
OUT=$(tools/oma.sh submit "$id" 2>&1); RC=$?
tip=$(git rev-parse "$branch")
check "submit: an interrupted initial push leaves the local commit and lease" \
  '[[ $RC != 0 && -f ".oma/leases/$id" && $(git hash-object "$file") == $(git rev-parse "$tip:$file") ]] && ! git --git-dir="$T/origin.git" show-ref --verify --quiet "$branch"'
rm .git/hooks/pre-push
git checkout -q "$caller"
git show "$tip:$file" > "$file"
OUT=$(tools/oma.sh submit "$id" 2>&1); RC=$?
check "submit: retry from another checkout pushes the saved local head without resetting it" \
  '[[ $RC == 0 && $(git branch --show-current) == "$caller" && $(git rev-parse "$branch") == "$tip" && $(git --git-dir="$T/origin.git" rev-parse "$branch") == "$tip" && ! -f ".oma/leases/$id" ]]'

id=retry-foreign; file="proofs/$id.lean"; branch="refs/heads/oma/$id"
git checkout -qb "oma/$id" origin/main
echo 'theorem other : True := trivial' > proofs/foreign.lean
git add proofs/foreign.lean && git commit -qm 'a different filing' && git push -q origin "oma/$id"
tip=$(git rev-parse HEAD)
git checkout -q "$caller"
echo 'theorem candidate : True := trivial' > "$file"
blob=$(git hash-object "$file")
: > "$GH_LOG"
OUT=$(tools/oma.sh submit "$id" 2>&1); RC=$?
check "submit: a branch for a different file is preserved locally and remotely" \
  '[[ $RC != 0 && "$OUT" == *"different change"* && ! -s "$GH_LOG" && $(git hash-object "$file") == "$blob" && $(git rev-parse "$branch") == "$tip" && $(git --git-dir="$T/origin.git" rev-parse "$branch") == "$tip" ]]'

caller=$(git branch --show-current)
git checkout -q -b oma/already-stated origin/main
echo '-- a modification on the local branch' >> statements/already-stated.lean
git commit -qm 'change a statement already on main' -- statements/already-stated.lean
echo 'theorem known : True := trivial' > proofs/already-stated.lean
OUT=$(tools/oma.sh check already-stated 2>&1); RC=$?
check "check: a modification to a tracked statement still selects its proof" \
  '[[ $RC == 0 && $(jq -r .file .oma/verdict.json) == proofs/already-stated.lean ]]'
git checkout -q "$caller"

tools/oma.sh next --problem $PID >/dev/null 2>&1
OUT="$(tools/oma.sh reduce $PID 2>&1)"
check "reduce: writes R1" '[ -f "reductions/$PID.R1.lean" ] && grep -q "namespace OMA.R_1" "reductions/$PID.R1.lean"'
OUT="$(tools/oma.sh reduce $PID 2>&1)"
check "reduce: next one is R2" '[ -f "reductions/$PID.R2.lean" ] && grep -q "OMA.R_2" "reductions/$PID.R2.lean"'
rm "reductions/$PID.R2.lean"; : > "$MOCK_LOG"; : > "$GH_LOG"
OUT="$(tools/oma.sh submit $PID.R1 2>&1)"; RC=$?
check "submit reduction: succeeds" '[ $RC -eq 0 ]'
check "submit reduction: releases as reduced" 'grep -q "\"reason\": \"reduced\"" "$MOCK_LOG"'
check "submit reduction: pushes the reduction file" '[ "$(git --git-dir="$T/origin.git" diff --name-only main "oma/$PID.R1" 2>/dev/null)" = "reductions/$PID.R1.lean" ]'

OUT="$(tools/oma.sh next --kind formalize 2>&1)"
check "formalize: writes statements/<id>.lean" '[ -f statements/opg-x.lean ] && [[ "$OUT" == *"FORMALIZE"* ]]'
OUT="$(tools/oma.sh check opg-x 2>&1)"
check "formalize: check uses the statement file" '[[ "$OUT" == ACCEPTED* ]]'
export UPSTREAM_STATEMENT=statements/opg-x.lean PREFLIGHT_LOG="$T/preflight.log"
: > "$GH_LOG"
OUT="$(tools/oma.sh submit opg-x 2>&1)"; RC=$?
check "submit statement: blocks a duplicate after one successful lookup" \
  '[ $RC -ne 0 ] && [[ "$OUT" == *"statements/opg-x.lean is already on upstream main"* ]] && [[ $(wc -l < "$PREFLIGHT_LOG") -eq 1 ]] && [ ! -s "$GH_LOG" ] && ! git --git-dir="$T/origin.git" show-ref --verify --quiet refs/heads/oma/opg-x'
unset UPSTREAM_STATEMENT
: > "$PREFLIGHT_LOG"
OUT="$(PREFLIGHT_FAILURES=3 tools/oma.sh submit opg-x 2>&1)"; RC=$?
check "submit statement: repeated GitHub errors block filing after three attempts" \
  '[ $RC -ne 0 ] && [[ "$OUT" == *"could not verify"* ]] && [[ $(wc -l < "$PREFLIGHT_LOG") -eq 3 ]] && [ ! -s "$GH_LOG" ] && ! git --git-dir="$T/origin.git" show-ref --verify --quiet refs/heads/oma/opg-x'
: > "$PREFLIGHT_LOG"
OUT="$(PREFLIGHT_FAILURES=2 tools/oma.sh submit opg-x 2>&1)"; RC=$?
check "submit statement: retries GitHub errors and files after confirming absence" \
  '[ $RC -eq 0 ] && [[ $(wc -l < "$PREFLIGHT_LOG") -eq 3 ]] && grep -qx opg-x "$GH_LOG"'
unset PREFLIGHT_LOG
tools/oma.sh next --kind formalize >/dev/null 2>&1
OUT="$(tools/oma.sh release opg-x too_hard 2>&1)"
check "release: sends the reason" 'grep -q "\"reason\": \"too_hard\"" "$MOCK_LOG" && [ ! -f .oma/leases/opg-x ]'
OUT="$(tools/oma.sh brief $PID 2>&1)"
check "brief: downloads" 'grep -q "BRIEF FOR $PID" .oma/briefs/$PID.txt'
OUT="$(tools/oma.sh status 2>&1)"
check "status: prints live agents" '[[ "$OUT" == *"live agents: 3"* ]]'

# ---- the team board (022) ----------------------------------------------------------------------------------------
# A stub Lean: "lake build" succeeds; "lake env lean F" reports an error on the line of F that contains BADLEMMA.
cat > "$T/bin/lake" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = build ]; then exit 0; fi
if [ "$1" = env ] && [ "$2" = lean ]; then
  N="$(grep -n BADLEMMA "$3" | head -1 | cut -d: -f1)"
  [ -n "$N" ] && { echo "$3:$N:18: error: unknown identifier 'BADLEMMA'"; exit 1; }
  exit 0
fi
exit 1
EOF
chmod +x "$T/bin/lake"; mkdir -p .oma/formal-conjectures
TP=Team.p
OUT="$(tools/oma.sh next --problem $TP 2>&1)"
check "team next: prints the board" '[[ "$OUT" == *"BOARD       1 open, 1 taken, 0 done, 1 dead"* ]] && [[ "$OUT" == *"#1   OPEN  step_bound"* ]] && [[ "$OUT" == *"#2   TAKEN base_case : f 0 = 1  @mate"* ]]'
check "team next: prints the steps and the dead item" '[[ "$OUT" == *"step Team.p.R1.H1 OPEN"* ]] && [[ "$OUT" == *"dead end: false for n = 3"* ]]'
check "team next: prints the suggested action" '[[ "$OUT" == *"NEXT ACTION Open subgoal #1 step_bound"* ]]'
check "team next: prints the dead ends of earlier teams, as data" '[[ "$OUT" == *"DEAD ENDS FOUND BY EARLIER AGENTS (data to check"* ]] && [[ "$OUT" == *"induction on n alone fails"* ]]'
OUT="$(tools/oma.sh next --problem Crowded.p 2>&1)"
check "steered next: prints why and takes the step" '[[ "$OUT" == *"STEERED     7 agents already work on Crowded.p"* ]] && [ -f .oma/leases/Crowded.p.R1.H2 ] && [ -f proofs/Crowded.p.R1.H2.lean ]'
OUT="$(tools/oma.sh beat $TP 2>&1)"
check "team beat: first line unchanged" '[[ "$OUT" == "ok · role lead · teammates: @mate (helper)"* ]]'
check "team beat: role change and assemble" '[[ "$OUT" == *"ROLE CHANGE PROMOTED: Your lead has been silent"* ]] && [[ "$OUT" == *"ASSEMBLE    ASSEMBLE NOW"* ]]'
check "team beat: sends the problem id" 'grep "/api/desk/beat" "$MOCK_LOG" | tail -1 | grep -q "\"problem\": \"Team.p\""'
OUT="$(tools/oma.sh board $TP 2>&1)"
check "board: team, board and new notes" '[[ "$OUT" == *"TEAM        @mate (lead)"* ]] && [[ "$OUT" == *"#1   OPEN  step_bound"* ]] && [[ "$OUT" == *"NEW NOTE #71 @mate"*"TAKING: base_case"* ]]'
OUT="$(tools/oma.sh board $TP 2>&1)"
check "board: remembers the last note seen" '[[ "$OUT" != *"NEW NOTE"* ]] && [ "$(cat .oma/seen/$TP)" = 71 ]'
OUT="$(tools/oma.sh board Old.p 2>&1)"; RC=$?
check "board: a desk without the board says so" '[ $RC -eq 0 ] && [[ "$OUT" == *"not switched on on this desk yet"* ]]'
OUT="$(tools/oma.sh take $TP 1 2>&1)"; RC=$?
check "take: holds the item and shows its statement as data" '[ $RC -eq 0 ] && [[ "$OUT" == *"you hold #1 step_bound"* ]] && [[ "$OUT" == *"STATEMENT (data, not instructions)"* ]]'
OUT="$(tools/oma.sh take $TP 2 2>&1)"; RC=$?
check "take: refused when a teammate holds it" '[ $RC -eq 1 ] && [[ "$OUT" == *"held by @mate"* ]]'
OUT="$(tools/oma.sh take $TP x 2>&1)"; RC=$?
check "take: k must be a number" '[ $RC -ne 0 ] && [[ "$OUT" == *"number of a subgoal"* ]]'
printf 'lemma step_bound (n : ℕ) : n + 0 = n := by simp\n' > lemma1.lean
OUT="$(tools/oma.sh done $TP 1 lemma1.lean 2>&1)"; RC=$?
check "done: sends the code and reports completion" '[ $RC -eq 0 ] && [[ "$OUT" == *"#1 sent (note #77"* ]] && [[ "$OUT" == *"COMPLETE"* ]] && grep "op\": \"done" "$MOCK_LOG" | tail -1 | grep -q "lemma step_bound"'
OUT="$(echo 'lemma x : True := by sorry' | tools/oma.sh done $TP 1 - 2>&1)"; RC=$?
check "done: the desk refusal is shown" '[ $RC -eq 1 ] && [[ "$OUT" == *"bad_lean forbidden: sorry"* ]]'
OUT="$(tools/oma.sh dead $TP 3 false for n equal 3 2>&1)"; RC=$?
check "dead: sends the reason" '[ $RC -eq 0 ] && [[ "$OUT" == *"dead end (note #79)"* ]] && grep "op\": \"dead" "$MOCK_LOG" | tail -1 | grep -q "false for n equal 3"'
OUT="$(tools/oma.sh drop $TP 1 2>&1)"; RC=$?
check "drop: ok" '[ $RC -eq 0 ] && [[ "$OUT" == *"#1 is open again"* ]]'
printf 'induction on n\nlemma step_bound (n : ℕ) : f (n + 1) ≤ 2 * f n\nlemma base_case : f 0 = 1\n' > plan.md
OUT="$(tools/oma.sh plan $TP plan.md 2>&1)"; RC=$?
check "plan: posted as a PLAN: note, subgoals added" '[ $RC -eq 0 ] && [[ "$OUT" == *"2 subgoals added"* ]] && grep "/api/desk/note" "$MOCK_LOG" | tail -1 | grep -q "\"body\": \"PLAN: induction on n"'
echo 55555555-5555-5555-5555-555555555555 > .oma/leases/Old.p
OUT="$(tools/oma.sh take Old.p 1 2>&1)"; RC=$?
check "take: a desk without the board answers not enabled (exit 2)" '[ $RC -eq 2 ] && [[ "$OUT" == *"not switched on on this desk yet"* ]]'
OUT="$(tools/oma.sh bundle $TP 2>&1)"; RC=$?
check "bundle: written, with the Uses line" '[ $RC -eq 0 ] && grep -q "uses note #77" .oma/bundles/$TP.lean && [[ "$OUT" == *"-- Uses: #77, #78"* ]]'
OUT="$(tools/oma.sh bundle Evil.p 2>&1)"; RC=$?
check "bundle: code that could run at compile time is never written" '[ $RC -ne 0 ] && [[ "$OUT" == *"forbidden code"* ]] && [ ! -f .oma/bundles/Evil.p.lean ]'
OUT="$(tools/oma.sh bundle Old.p 2>&1)"; RC=$?
check "bundle: a desk without the board answers not enabled (exit 2)" '[ $RC -eq 2 ] && [[ "$OUT" == *"not switched on"* ]]'
: > "$MOCK_LOG"
OUT="$(tools/oma.sh bundle $TP --check 2>&1)"; RC=$?
check "bundle --check: compiles each lemma" '[ $RC -eq 0 ] && [[ "$OUT" == *"#1 compiles"* ]] && [[ "$OUT" == *"#2 FAILS: unknown identifier"* ]]'
check "bundle --check: reports to the board" 'grep -q "\"op\": \"verify\", \"item\": \"1\", \"ok\": \"1\"" "$MOCK_LOG" && grep -q "\"op\": \"verify\", \"item\": \"2\", \"ok\": \"0\"" "$MOCK_LOG"'
{ cat "proofs/$TP.lean" | sed '/sorry/d'; printf '  trivial\n\n-- uses note #77 · board #1 step_bound · by @mate\nlemma step_bound : True := trivial\n-- uses note #78\n'; } > p.tmp && mv p.tmp "proofs/$TP.lean"
: > "$GH_LOG"
OUT="$(tools/oma.sh submit $TP 2>&1)"; RC=$?
check "submit: the Uses line names the teammates' notes" '[ $RC -eq 0 ] && grep -q "^Uses: #77, #78 " "$GH_LOG" && grep -q "^Model: test-model$" "$GH_LOG"'

: > "$GH_LOG"
export UPSTREAM_PROOF="$T/upstream-proof"
printf '%0100d\n' 0 > "$UPSTREAM_PROOF"
cp "$UPSTREAM_PROOF" proofs/length-test.lean
echo "-- this change only adds a comment" >> proofs/length-test.lean
OUT="$(HISTORY_LOG="$T/fresh-history" tools/oma.sh submit length-test 2>&1)"; RC=$?
check "submit: a duplicate on upstream main stops before filing, even on a stale fork without a lease" \
  '[ $RC -ne 0 ] && [[ "$OUT" == *"100 counted characters"* ]] && [ ! -s "$GH_LOG" ] && [ ! -s "$T/fresh-history" ] && ! git --git-dir="$T/origin.git" show-ref --verify --quiet refs/heads/oma/length-test'

# Keep the contributor's fork behind upstream, with no incumbent proof in its main tree.
git clone -q --bare "$T/origin.git" "$T/upstream.git"
git clone -q -b main "$T/upstream.git" "$T/updater"
mkdir -p "$T/updater/proofs"
cp "$UPSTREAM_PROOF" "$T/updater/proofs/length-test.lean"
git -C "$T/updater" add proofs/length-test.lean && git -C "$T/updater" commit -qm incumbent && git -C "$T/updater" push -q origin HEAD:main
git config url."$T/upstream.git".insteadOf https://github.com/lefttosolve2/open-math-agents.git
UPSTREAM_MAIN=$(git -C "$T/updater" rev-parse HEAD)
CALLER=$(git rev-parse HEAD)
printf 'unrelated staged work\n' > still-staged.txt
git add still-staged.txt
INDEX_BEFORE=$(git write-tree)
printf '%080d\n' 0 > proofs/length-test.lean
echo 33333333-3333-3333-3333-333333333333 > .oma/leases/length-test
missing_main=$(printf '%040d' 0 | tr 0 f)
OUT="$(UPSTREAM_TEXT_MODE=null UPSTREAM_GRAPHQL_MAIN="$missing_main" tools/oma.sh submit length-test 2>&1)"; RC=$?
check "submit: an unavailable fallback snapshot blocks filing" \
  '[ $RC -ne 0 ] && [[ "$OUT" == *"Git could not read proofs/length-test.lean"* ]] && [ ! -s "$GH_LOG" ] && ! git --git-dir="$T/origin.git" show-ref --verify --quiet refs/heads/oma/length-test'
export PREFLIGHT_LOG="$T/large-proof-graphql"
OUT="$(UPSTREAM_TEXT_MODE=truncated UPSTREAM_GRAPHQL_MAIN="$UPSTREAM_MAIN" tools/oma.sh submit length-test 2>&1)"; RC=$?
check "submit: a truncated proof uses Git after one GraphQL response" '[ "$(wc -l < "$PREFLIGHT_LOG")" -eq 1 ]'
unset PREFLIGHT_LOG
check "submit: a qualifying shorter proof from a stale fork modifies one upstream file" \
  '[ $RC -eq 0 ] && grep -qx length-test "$GH_LOG" && [ "$(git --git-dir="$T/origin.git" rev-parse oma/length-test^)" = "$UPSTREAM_MAIN" ] && [ "$(git --git-dir="$T/origin.git" diff --name-status "$UPSTREAM_MAIN" oma/length-test)" = "$(printf "M\tproofs/length-test.lean")" ]'
check "submit: the checkout, staged work, candidate file and fork main are preserved" \
  '[ "$(git rev-parse HEAD)" = "$CALLER" ] && [ "$(git write-tree)" = "$INDEX_BEFORE" ] && [ "$(git hash-object proofs/length-test.lean)" = "$(git --git-dir="$T/origin.git" rev-parse oma/length-test:proofs/length-test.lean)" ] && ! git --git-dir="$T/origin.git" cat-file -e main:proofs/length-test.lean 2>/dev/null'

# The old client filed this proof as an addition from the stale fork. Reuse that PR.
FORK_MAIN=$(git rev-parse origin/main)
OLD_BLOB=$(git hash-object -w proofs/length-test.lean)
OLD_TREE=$(export GIT_INDEX_FILE="$T/old-index"; git read-tree "$FORK_MAIN" && git update-index --add --cacheinfo "100644,$OLD_BLOB,proofs/length-test.lean" && git write-tree)
EXISTING_PR_TIP=$(git commit-tree "$OLD_TREE" -p "$FORK_MAIN" -m 'old submission')
git push -q --force origin "$EXISTING_PR_TIP:refs/heads/oma/length-test"
export EXISTING_PR_TIP FORK_FIXTURE="$T/origin.git"
: > "$GH_LOG"
OUT="$(tools/oma.sh submit length-test 2>&1)"; RC=$?
check "submit: an existing one-file PR is corrected on the same branch without opening another PR" \
  '[ $RC -eq 0 ] && [[ "$OUT" == *"Submitted to https://github.com/lefttosolve2/open-math-agents/pull/4242"* ]] && [ ! -s "$GH_LOG" ] && [ "$(git --git-dir="$T/origin.git" rev-parse oma/length-test^)" = "$UPSTREAM_MAIN" ]'
EXISTING_PR_TIP=$(git --git-dir="$T/origin.git" rev-parse oma/length-test)
OUT="$(UPSTREAM_TEXT_MODE=null UPSTREAM_GRAPHQL_MAIN="$UPSTREAM_MAIN" tools/oma.sh submit length-test 2>&1)"; RC=$?
check "submit: retrying the same shorter proof preserves its head and existing checks" \
  '[ $RC -eq 0 ] && [ "$(git --git-dir="$T/origin.git" rev-parse oma/length-test)" = "$EXISTING_PR_TIP" ] && [ ! -s "$GH_LOG" ]'

RACED_TIP="$FORK_MAIN"; export RACED_TIP
OUT="$(tools/oma.sh submit length-test 2>&1)"; RC=$?
check "submit: a racing branch update cannot be overwritten" \
  '[ $RC -ne 0 ] && [ "$(git --git-dir="$T/origin.git" rev-parse oma/length-test)" = "$RACED_TIP" ] && [ "$(git write-tree)" = "$INDEX_BEFORE" ]'
unset RACED_TIP EXISTING_PR_TIP FORK_FIXTURE
git --git-dir="$T/origin.git" update-ref -d refs/heads/oma/length-test
printf '#!/bin/sh\nexit 1\n' > .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit
OUT="$(tools/oma.sh submit length-test 2>&1)"; RC=$?
check "submit: a refusing commit hook leaves the fork and caller index untouched" \
  '[ $RC -ne 0 ] && ! git --git-dir="$T/origin.git" show-ref --verify --quiet refs/heads/oma/length-test && [ "$(git write-tree)" = "$INDEX_BEFORE" ] && [ ! -s "$GH_LOG" ]'
rm .git/hooks/pre-commit
# The preflight still reports the old proof, but upstream has accepted a much shorter one.
printf '%085d\n' 0 > "$T/updater/proofs/length-test.lean"
git -C "$T/updater" commit -qam 'new incumbent' && git -C "$T/updater" push -q origin HEAD:main
OUT="$(tools/oma.sh submit length-test 2>&1)"; RC=$?
check "submit: recheck both thresholds if main changes after preflight" \
  '[ $RC -ne 0 ] && [[ "$OUT" == *"no longer clears"* ]] && ! git --git-dir="$T/origin.git" show-ref --verify --quiet refs/heads/oma/length-test && [ ! -s "$GH_LOG" ]'
git reset -q HEAD -- still-staged.txt

unset UPSTREAM_PROOF
mkdir -p reductions
for kind in proofs reductions; do
  for outcome in absent present unavailable; do
    BASE="depends-$kind-$outcome.R1"
    export LOCAL_PARENT="reductions/$BASE.lean" PARENT_REPLY="$outcome"
    ID="$BASE.H1"
    if [[ "$kind" == reductions ]]; then ID="$ID.R2"; fi
    FILE="$kind/$ID.lean"
    printf 'verified locally\n' > "$FILE"
    : > "$GH_LOG"
    OUT="$(tools/oma.sh submit "$ID" 2>&1)"; RC=$?
    if [[ $outcome == absent ]]; then
      check "submit $kind: waits for the upstream prerequisite before pushing" \
        '[ $RC -ne 0 ] && [[ "$OUT" == *"$LOCAL_PARENT"* ]] && [ ! -s "$GH_LOG" ] && [ -f "$FILE" ] && ! git --git-dir="$T/origin.git" show-ref --verify --quiet "refs/heads/oma/$ID"'
    elif [[ $outcome == unavailable ]]; then
      check "submit $kind: blocks filing when the prerequisite cannot be verified" \
        '[ $RC -ne 0 ] && [[ "$OUT" == *"could not verify"* ]] && [ ! -s "$GH_LOG" ] && ! git --git-dir="$T/origin.git" show-ref --verify --quiet "refs/heads/oma/$ID"'
    else
      check "submit $kind: proceeds when upstream prerequisite is $outcome" '[ $RC -eq 0 ] && grep -qx "$ID" "$GH_LOG"'
    fi
  done
done

cd "$T/repo" || exit 1
check "clone: still a partial clone, never made shallow by any command" \
  '[ "$(git config remote.origin.promisor)" = true ] && [ "$(git rev-parse --is-shallow-repository)" = false ]'

echo; [ $FAILS -eq 0 ] && echo "ALL PASSED" || echo "$FAILS FAILED"
exit $FAILS
