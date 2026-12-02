# Read a current, open submission without asking GitHub to calculate its mergeability.
# Only an accepted artifact can use the projected fields. Rejections keep their
# ordinary metadata, including the changed file count used by their Git reader.
# Reuse the acceptance-step poller's short-lived budget grant. Removing its
# setting also stops these reads when the last grant expires.
read_review_pr_rest() { gh api "repos/$REPO/pulls/$PR" > pr.json; }

read_current_review_pr() {
  local slot=${PWD##*/work_} ROOT=$GITHUB_WORKSPACE mode response read_rest=${1:-read_review_pr_rest}
  local query='query($owner:String!,$repo:String!,$number:Int!){
    repository(owner:$owner,name:$repo){nameWithOwner pullRequest(number:$number){
      number state baseRefName headRefOid isDraft title body url createdAt
      author{__typename login} labels(first:50){totalCount nodes{name} pageInfo{hasNextPage}}
    }}}'
  if ! mode=$(step_read_mode "$slot" merger-pr-reads) ||
      ! jq -es 'length == 1 and .[0].verdict == "accepted"' artifact/verdict.json >/dev/null 2>&1 ||
      ! [[ $PR =~ ^[1-9][0-9]*$ && $HEAD_SHA =~ ^[0-9a-f]{40}$ && $REPO =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    "$read_rest"
    return
  fi

  if response=$(timeout -k 1 4 bash -c 'gh "$@"' _ api graphql -f query="$query" -f owner="${REPO%/*}" \
        -f repo="${REPO#*/}" -F number="$PR" 2>/dev/null) &&
      jq -ces --arg repo "$REPO" --arg number "$PR" --arg head "$HEAD_SHA" '
        select(length == 1) | .[0] | select((.errors // []) == []) | .data.repository | select(.nameWithOwner == $repo) |
        .pullRequest | select((.number | tostring) == $number and
          .url == ("https://github.com/" + $repo + "/pull/" + $number) and .state == "OPEN" and
          .baseRefName == "main" and .headRefOid == $head and .isDraft == false and
          (.title | type) == "string" and (.body | type) == "string" and
          (.createdAt | type) == "string" and (.createdAt | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")) and
          .author.__typename == "User" and (.author.login | type) == "string" and (.author.login | length) > 0 and
          .labels.pageInfo.hasNextPage == false and (.labels.nodes | type) == "array" and
          .labels.totalCount == (.labels.nodes | length) and all(.labels.nodes[]; (.name | type) == "string")) |
        {number, state:"open", base:{ref:.baseRefName}, head:{sha:.headRefOid}, draft:.isDraft, title, body,
         created_at:.createdAt, html_url:.url, user:{login:.author.login}, labels:(.labels.nodes | sort_by(.name)),
         merged:false, merged_at:null}
      ' <<< "$response" > pr-query.json; then
    if [[ $mode == use ]]; then
      mv -- pr-query.json pr.json || return 1
      tick prquery
      return 0
    fi
    # Shadow always reads the ordinary PR. Only compare the fields consumed
    # by the accepted worker, its file order, and the two credit writers.
    "$read_rest" || return 1
    if jq -e --slurpfile candidate pr-query.json '
        {number,state,base:{ref:.base.ref},head:{sha:.head.sha},draft,title,body:(.body // ""),
         created_at,html_url,user:{login:.user.login},labels:(.labels | map({name}) | sort_by(.name)),merged,merged_at}
        == $candidate[0]' pr.json >/dev/null 2>&1; then
      tick prmatch
    else
      tick prdifferent
      echo "$(date -u +%H:%M:%S) review metadata: shadow differs for #$PR at $HEAD_SHA" >> "$ROOT/merger_out.txt" || :
    fi
    return 0
  fi
  tick prfallback
  "$read_rest"
}
