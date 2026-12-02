#!/usr/bin/env bash
# Tells the site that pull request $1 was merged. Run only by the trusted verdict workflow (never on PR code).
# It reads the pull request with the workflow's own GitHub token and sends it with an OIDC token that proves to the
# site where the request comes from, so the site needs no GitHub API call of its own (anonymous calls are rate-limited).
set -euo pipefail
PR="$1"
# An API, payload or authentication error can exit early under set -e.
# Keep the PR retryable on every nonterminal exit.
trap 'if (( $? != 0 )); then echo "$PR" >> "${CREDIT_RETRY_FILE:-/dev/null}"; fi' EXIT
SITE="${OMA_SITE:-https://lefttosolve.com}"
# The caller may pass the pull request it already read (CREDIT_PR) and the merge commit it just made (MERGE_SHA):
# then no API call is needed here (the GitHub API budget is shared by every job of the repository).
if [[ -n ${CREDIT_EXPECT_HEAD:-}${CREDIT_EXPECT_MERGE:-} ]]; then
  # Recover only the merge that the atomic writer published. GitHub may
  # still show an open PR or a synthetic merge SHA while processing the push.
  pr=$(gh api "repos/$REPO/pulls/$PR")
  jq -e --argjson number "$PR" --arg head "$CREDIT_EXPECT_HEAD" --arg sha "$CREDIT_EXPECT_MERGE" \
    '.number == $number and .merged == true and .base.ref == "main" and
     .head.sha == $head and .merge_commit_sha == $sha and .changed_files == 1' \
    <<< "$pr" >/dev/null || exit 1
elif [ -n "${CREDIT_PR:-}" ] && [ -s "${CREDIT_PR}" ] && [ -n "${MERGE_SHA:-}" ]; then
  pr=$(jq --arg sha "$MERGE_SHA" '.merged = true | .merge_commit_sha = $sha' "$CREDIT_PR")
else
  # right after a merge through GraphQL (gh pr merge) the REST API can still say merged=false for a few seconds, and
  # the site then refuses the credit (not_merged): wait for GitHub to agree, then send
  for TRY in 1 2 3; do
    pr=$(gh api "repos/$REPO/pulls/$PR") || pr=""
    [ "$(printf '%s' "$pr" | jq -r '.merged // false' 2>/dev/null)" = true ] && break
    sleep 4
  done
  [ -n "$pr" ] || exit 1
  own_merge_check=1
fi
merge_sha=$(jq -r '.merge_commit_sha // ""' <<< "$pr"); head_sha=$(jq -r '.head.sha // ""' <<< "$pr")
[[ $merge_sha =~ ^[0-9a-f]{40}$ ]] || merge_sha=""; [[ $head_sha =~ ^[0-9a-f]{40}$ ]] || head_sha=""
commit=""
# The merge commit as GitHub describes it (parents, and each changed file with its blob id and patch): read once.
merge_commit() { [ -n "$commit" ] || { [ -n "$merge_sha" ] && commit=$(gh api "repos/$REPO/commits/$merge_sha"); } || commit=""; [ -n "$commit" ]; }

# --- Default mode only (no CREDIT_PR/MERGE_SHA, no CREDIT_EXPECT_*): the pull request needs a merge commit of its own.
# GitHub's merged flag follows the head commit: it is also true for a pull request that only reuses the head of another
# one merged on main, and verdict.yml would then credit it with its OIDC token. So the merge commit GitHub names must be
# this pull request's: a squash (one parent, not the head itself) whose subject ends " (#N)", or a merge whose second
# parent is the head and whose subject ends " (#N)" (tools/git_merge.sh) or starts "Merge pull request #N from ".
# A failure is final (exit 0, nothing sent, no ledger line) only once that commit is on main, so it cannot change any
# more; before that (GitHub may name a provisional merge commit for a few seconds), or if GitHub cannot be read, the
# pull request stays on the retry list (exit 1). The other modes are given a pull request the merger itself merged.
if [[ ${own_merge_check:-} == 1 ]]; then
  merge_commit || exit 1
  if ! jq -e --argjson n "$PR" --arg head "$head_sha" --arg merge "$merge_sha" '
      (.commit.message // "" | split("\n")[0]) as $subject | (.parents // []) as $parents
      | ($parents | length) as $count | ($subject | endswith(" (#\($n))")) as $numbered
      | ($count == 1 and $merge != $head and $numbered)
        or ($count == 2 and $head != "" and $parents[1].sha == $head
            and ($numbered or ($subject | startswith("Merge pull request #\($n) from "))))' <<< "$commit" >/dev/null; then
    on_main=$(gh api "repos/$REPO/compare/main...$merge_sha" --jq .status 2>/dev/null) || on_main=""
    if [[ $on_main == behind || $on_main == identical ]]; then
      echo "#$PR: not credited: merge commit $merge_sha is not this pull request's own merge (its head was merged by another pull request)"
      exit 0
    fi
    exit 1
  fi
fi
# --- end of the default-mode check
# the caller may pass the file list it already fetched for this same pull request (saves an API call)
if [ -n "${CREDIT_FILES:-}" ] && [ -s "${CREDIT_FILES}" ]; then files=$(cat "$CREDIT_FILES")
elif ! files=$(gh api "repos/$REPO/pulls/$PR/files"); then
  # Since 30 Nov GitHub answers most /pulls/N/files calls with 500/502, and every retried credit stopped here. The
  # change the merge put on main is the merge commit's change against its first parent: the same file list, taken only
  # from a squash commit (one parent) or from a merge commit whose second parent is the pull request's head.
  merge_commit || exit 1
  files=$(jq -ce --arg head "$head_sha" '
    select((.parents | length) == 1 or ((.parents | length) == 2 and $head != "" and .parents[1].sha == $head))
    | [.files[] | {filename, status}]' <<< "$commit") || exit 1
fi
# The merged file itself, for the site when it cannot read GitHub (lib/mergedsource.ts): only a new proof or reduction
# needs it, sent with its git blob id. From this checkout when it holds the merge commit, or the head (a new file is
# merged as exactly the head's blob: tools/git_merge.sh), else rebuilt from the merge commit's patch and kept only if
# it hashes to the blob id GitHub gives for that file. Without it the site reads GitHub as before.
: > merged_source; blob=""
file=$(jq -r 'if length == 1 and .[0].status == "added" then .[0].filename else "" end' <<< "$files" 2>/dev/null) || file=""
if [[ $file =~ ^(proofs|reductions)/[A-Za-z0-9_.\'-]+\.lean$ && -n $merge_sha ]]; then
  git=(timeout 20 git -C "$(dirname "$0")/..")
  for rev in "$merge_sha" "$head_sha"; do
    [ -n "$rev" ] && blob=$("${git[@]}" rev-parse -q --verify "$rev:$file" 2>/dev/null) \
      && "${git[@]}" cat-file blob "$blob" > merged_source 2>/dev/null && break
    blob=""
  done
  if [ -z "$blob" ] && merge_commit; then
    blob=$(jq -r --arg f "$file" '[(.files // [])[] | select(.filename == $f and .status == "added")][0].sha // ""' <<< "$commit" 2>/dev/null) || blob=""
    jq -j --arg f "$file" '[(.files // [])[] | select(.filename == $f and .status == "added")][0].patch // ""
      | split("\n") | select(length > 1 and (.[0] | startswith("@@ -0,0 +1"))) | .[1:]
      | (if .[-1] == "\\ No newline at end of file" then [.[:-1], ""] else [., "\n"] end) as [$lines, $end]
      | select($lines | all(startswith("+"))) | ($lines | map(.[1:]) | join("\n")) + $end' <<< "$commit" > merged_source 2>/dev/null || : > merged_source
  fi
  [[ $blob =~ ^[0-9a-f]{40}$ && $(git hash-object merged_source) == "$blob" ]] || { blob=""; : > merged_source; }
fi
# The credit ledger (lib/ledgercore.ts): one line per merged pull request in $LEDGER_FILE (set by the merger, which
# posts the lines to the site's /api/ledger), so the credit shows even if the site's database loses it. Never in the
# way of the credit itself.
if [ -n "${LEDGER_FILE:-}" ]; then
  { printf '%s' "$pr" > ledger_pr.json && printf '%s' "$files" > ledger_files.json \
    && timeout 40 python3 -I "$(dirname "$0")/ledger_entry.py" ledger_pr.json ledger_files.json; } >/dev/null 2>&1 || true
fi
oidc=""
if [ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]; then
  oidc=$(curl -sS -m 30 -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=lefttosolve.com" | jq -r '.value // ""')
fi
jq -n --argjson pr "$pr" --argjson files "$files" --arg oidc "$oidc" --rawfile source merged_source --arg blob "$blob" '{
  pr: $pr.number, oidc: $oidc, merged: $pr.merged, base: $pr.base.ref, handle: $pr.user.login, body: ($pr.body // ""),
  mergeSha: $pr.merge_commit_sha, url: $pr.html_url, openedAt: ($pr.created_at // null), files: [$files[] | {filename, status}]
} + (if $blob == "" then {} else {source: $source, sourceBlob: $blob} end)' > credit.json
# The site answers {"ok":true} when the credit is recorded. A transient error (GitHub or database busy, merge not seen
# yet) is retried here, then handed to the merger (CREDIT_RETRY_FILE), which retries it every 10 minutes; a refusal
# for a reason that will not change (unknown problem, bad reduction) is final.
# One try of at most 15 s: a slow or failing site must never hold a verdict slot of the merger; the merger retries
# failures later in the background.
for TRY in 1; do
  OUT=$(curl -sS -m 15 -X POST "$SITE/api/verdict" -H "Content-Type: application/json" --data @credit.json 2>&1 || true)
  echo "$OUT"
  printf '%s' "$OUT" | grep -q '"ok":true' && exit 0
  printf '%s' "$OUT" | grep -qE '"error":"(unknown_problem|unknown_step|unknown_target|bad_reduction|too_many_reductions|not_a_single_new_file|not_a_proof|not_formalized_yet|hyps_out_of_range|bad_request)"' && exit 0
done
exit 1
