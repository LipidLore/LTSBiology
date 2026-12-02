#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../tools/merger_spacing.sh"
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export GITHUB_WORKSPACE=$fixture OMA_WRITER_SPACING=1 OMA_WRITER_CLOCK="$fixture/clock"
export OMA_PUSH_GAP=0
fixture_now=1000000000
date() { printf '%s\n' "$fixture_now"; }

echo "$(( $(date +%s) - 92 ))" > "$OMA_WRITER_CLOCK"
writer_transport true
if writer_transport touch "$fixture/push"; then exit 1; fi
[[ ! -e $fixture/push ]]

echo "$(( $(date +%s) - 92 ))" > "$OMA_WRITER_CLOCK"
if writer_transport false; then exit 1; fi
read -r quiet_until < "$OMA_WRITER_CLOCK"
(( quiet_until >= $(date +%s) + 98 ))

echo "$(( $(date +%s) - 92 ))" > "$OMA_WRITER_CLOCK"
touch "$fixture/writer-block-main"
if writer_transport touch "$fixture/push"; then exit 1; fi
[[ ! -e $fixture/push ]]
rm "$fixture/writer-block-main"
echo "$(( $(date +%s) + 15 ))" > "$fixture/writer-next-push"
if writer_transport touch "$fixture/push"; then exit 1; fi
OMA_WRITER_RECONCILING=1 writer_transport touch "$fixture/push"
[[ -e $fixture/push ]]

mkdir -p "$fixture/base/.github"
printf '300\n' > "$fixture/base/.github/merger-push-gap"
rm "$fixture/writer-next-push" "$fixture/push"
echo "$((fixture_now - 299))" > "$OMA_WRITER_CLOCK"
if writer_transport touch "$fixture/push"; then exit 1; fi
[[ ! -e $fixture/push ]]
fixture_now=$((fixture_now + 1))
writer_transport touch "$fixture/push"
[[ -e $fixture/push ]]

fixture_now=$((fixture_now + 300))
if writer_transport false; then exit 1; fi
read -r quiet_until < "$OMA_WRITER_CLOCK"
(( quiet_until == fixture_now + 100 ))
fixture_now=$((quiet_until + 299))
if writer_pacing_ready; then exit 1; fi
fixture_now=$((fixture_now + 1))
writer_pacing_ready

printf '0\n' > "$fixture/base/.github/merger-push-gap"
echo "$((fixture_now - 90))" > "$OMA_WRITER_CLOCK"
if writer_pacing_ready; then exit 1; fi
fixture_now=$((fixture_now + 1))
writer_pacing_ready
