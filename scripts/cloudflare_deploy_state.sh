#!/usr/bin/env bash
set -euo pipefail

deployments="repos/$GITHUB_REPOSITORY/deployments"
environment=cloudflare-production

fingerprint_inputs() {
  local workflow=.github/workflows/deploy-cloudflare.yml
  local workflow_blob
  # A queued run checks out newer main but still executes the workflow from its own revision.
  workflow_blob=$(git rev-parse --verify "$GITHUB_WORKFLOW_SHA:$workflow" 2>/dev/null) ||
    workflow_blob=$(gh api "repos/$GITHUB_REPOSITORY/contents/$workflow?ref=$GITHUB_WORKFLOW_SHA" --jq .sha) || return 1
  [[ $workflow_blob =~ ^[0-9a-f]{40}$ ]] || return 1

  {
    # Use Git tree entries so this also works with a sparse checkout. Include the config and lockfiles read by the
    # build, all catalogue sources, and the effective public build settings and catalogue import settings.
    printf '%s\0' 'cloudflare-deploy-v1' "$workflow_blob" \
      "$CLOUDFLARE_ACCOUNT_ID" "$D1_CATALOG_ID" "$SEED_D1_FULL" \
      "$NEXT_PUBLIC_SITE_URL" "$NEXT_PUBLIC_SUPPORT_URL" "$NEXT_PUBLIC_SPONSOR_URL" \
      "$NEXT_PUBLIC_CARD_URL" "$NEXT_PUBLIC_GITHUB_SPONSORS_URL" "$NEXT_PUBLIC_PHYSICS"
    git ls-tree -z HEAD -- app components content data lib public scripts statements types worker \
      package.json package-lock.json .npmrc next.config.mjs vite.config.ts cloudflare.config.ts tsconfig.json \
      .env .env.local .env.production .env.production.local || return 1
    # build_data uses proofs/<id>.lean existence to classify problems. Proof body edits have no effect.
    git ls-tree -z --name-only HEAD proofs/ | while IFS= read -r -d '' path; do
      if [[ $path == *.lean ]]; then printf '%s\0' "$path"; fi
    done
  } | sha256sum | cut -d ' ' -f 1
}

case "${1:-}" in
  check)
    deploy=true
    fingerprint=$(fingerprint_inputs) || fingerprint=
    if [[ $GITHUB_EVENT_NAME == workflow_dispatch || $GITHUB_RUN_ATTEMPT != 1 ]]; then
      echo 'Manual deploy or rerun requested.'
    elif [[ -n $fingerprint ]] &&
      latest=$(gh api "$deployments?environment=$environment&per_page=1") &&
      id=$(jq -er --arg fingerprint "$fingerprint" '
        .[0] | select((.payload | if type == "string" then fromjson? else . end | .fingerprint) == $fingerprint)
        | .id | numbers
      ' <<< "$latest") &&
      status=$(gh api "$deployments/$id/statuses?per_page=1" --jq '.[0].state') &&
      [[ $status == success ]]; then
      deploy=false
      echo 'Deploy inputs match the latest successful Cloudflare deployment. Skipping build and deploy.'
    else
      echo 'No matching successful Cloudflare deployment was found. Proceeding with deploy.'
    fi
    printf 'deploy=%s\nfingerprint=%s\n' "$deploy" "$fingerprint" >> "$GITHUB_OUTPUT"
    ;;
  begin)
    # Always create a new record before touching D1 or the Worker. A partial or cancelled deploy must prevent an
    # older success from suppressing a retry, even if main has since reverted to that older fingerprint.
    ref=$(git rev-parse HEAD)
    id=$(jq -n --arg ref "$ref" --arg environment "$environment" --arg fingerprint "$DEPLOY_FINGERPRINT" \
      '{ref: $ref, environment: $environment, auto_merge: false, required_contexts: [], payload: {fingerprint: $fingerprint}}' |
      gh api --method POST "$deployments" --input - --jq .id)
    [[ $id =~ ^[0-9]+$ ]]
    printf 'deployment_id=%s\n' "$id" >> "$GITHUB_OUTPUT"
    ;;
  finish)
    state=failure
    if [[ $SMOKE_OUTCOME == success ]]; then state=success; fi
    gh api --method POST "$deployments/$DEPLOYMENT_ID/statuses" \
      -f state="$state" -F auto_inactive=false \
      -f log_url="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/attempts/$GITHUB_RUN_ATTEMPT" >/dev/null
    ;;
  *)
    echo "Usage: $0 check|begin|finish" >&2
    exit 2
    ;;
esac
