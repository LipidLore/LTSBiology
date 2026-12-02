#!/usr/bin/env bash
# Read the first-parent diff for an already rejected revision. All other
# results return to the ordinary reviewer with its complete private checkout.
set -euo pipefail
slot=${PWD##*/work_}
control="$GITHUB_WORKSPACE/base/.github/merger-rejected-diff"
read -r mode limit until extra < "$control"
[[ $mode == use && -z $extra && $slot =~ ^[1-9][0-9]*$ &&
   $limit =~ ^[1-9][0-9]?$ && $until =~ ^[1-9][0-9]{9}$ ]] &&
    (( slot <= limit && ${EPOCHSECONDS:-$(date -u +%s)} < until )) || exit 1
[[ $PR =~ ^[1-9][0-9]*$ && $HEAD_SHA =~ ^[0-9a-f]{40}$ ]] || exit 1
jq -e '.verdict == "rejected"' artifact/verdict.json >/dev/null
jq -e --arg head "$HEAD_SHA" '.state == "open" and .base.ref == "main" and .head.sha == $head and .changed_files == 1' pr.json >/dev/null

# Only the scratch repository may omit blobs. Read its trees without lazy
# downloads. The private checkout retains its ordinary objects and settings.
config=$(git -C base rev-parse --path-format=absolute --git-path config)
stage=$(mktemp -d "$PWD/rejected-diff.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
git init -q --bare "$stage"
g=(git --no-lazy-fetch --git-dir="$stage")
"${g[@]}" config remote.origin.promisor true
"${g[@]}" config remote.origin.partialclonefilter blob:none
timeout 10 "${g[@]}" -c include.path="$config" fetch -q --no-tags --depth=2 --filter=blob:none origin "refs/pull/$PR/merge"
read -r tip base head extra <<< "$("${g[@]}" rev-list --parents -n1 FETCH_HEAD)"
[[ $tip =~ ^[0-9a-f]{40}$ && $base =~ ^[0-9a-f]{40}$ && $head == "$HEAD_SHA" && -z $extra ]] || exit 1
diff=$("${g[@]}" diff --name-status "$base" "$tip")
# Use the ordinary first-parent diff. Only a single supported change qualifies.
# Renames, missing objects and unusual names return to the full checkout.
IFS=$'\t' read -r status path <<< "$diff"
pattern="^(proofs|reductions|statements)/[A-Za-z0-9_.'-]+\\.lean$"
[[ $diff == "$status"$'\t'"$path" && $path =~ $pattern ]] || exit 1
case "$status" in
    A) change=added ;;
    M) [[ $path == proofs/* ]] || exit 1; change=modified ;;
    *) exit 1 ;;
esac
jq -nc --arg file "$path" --arg change "$change" '[{filename:$file,status:$change}]'
