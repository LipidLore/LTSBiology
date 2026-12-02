#!/usr/bin/env bash
# A18 master test runner: everything CI runs, in one command, with a pass/fail table at the end.
#   1. TypeScript typecheck (tsc --noEmit)
#   2. Secret scan + deployment policy lint (scripts/deploy)
#   3. Every offline unit suite under tests/unit/A*/ (*.smoke.ts[x], *.unit.ts; live.* suites need production secrets
#      and are excluded; run them by hand per their headers)
#   4. Real-Postgres SQL suites from A03/A08/A09/A13 on a throwaway PostgreSQL 17 cluster
#   5. The 27-scenario integration suite (PostgreSQL 17 + PostgREST + real route handlers): tests/integration/run.sh
# Usage: tests/run_all.sh [--skip-typecheck] [--skip-static] [--skip-unit] [--skip-sql] [--skip-integration]
# Needs: Node 22+, npm ci done, PostgreSQL 17 binaries (PG_BIN or /usr/lib/postgresql/17/bin), curl (PostgREST download once).
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
TSX=(npx --yes tsx@4)
SKIP=" $* "
declare -a NAMES=() STATUS=() SECS=()
FAILED=0
LOGDIR="$(mktemp -d "${TMPDIR:-/tmp}/ltsb-a18-logs-XXXXXX")"
trap 'rm -rf "$LOGDIR"' EXIT

step() { # step <name> <command...>
  local name="$1"; shift
  local log="$LOGDIR/$(echo "$name" | tr -c 'A-Za-z0-9' '_').log" t0=$SECONDS rc
  printf '%-58s ' "$name"
  "$@" >"$log" 2>&1; rc=$?
  local dt=$((SECONDS - t0))
  NAMES+=("$name"); SECS+=("$dt")
  if [ $rc -eq 0 ]; then STATUS+=("PASS"); echo "PASS (${dt}s)"
  else STATUS+=("FAIL"); FAILED=$((FAILED + 1)); echo "FAIL (${dt}s, exit $rc)"; echo "------- last 60 lines of $name"; tail -60 "$log"; echo "-------"; fi
  # surface suite summaries
  grep -hE '^(SUMMARY|[0-9]+ passed|.*[0-9]+/[0-9]+ (passed|checks)|PASS [0-9]+|pass(ed)?[=:] ?[0-9]+)' "$log" 2>/dev/null | tail -2 | sed 's/^/    /' || true
}

if [[ "$SKIP" != *" --skip-typecheck "* ]]; then
  step "typecheck (tsc --noEmit)" npx tsc --noEmit -p .
fi
if [[ "$SKIP" != *" --skip-static "* ]]; then
  step "secret scan (scripts/deploy/secret-scan.mjs)" node scripts/deploy/secret-scan.mjs
  step "policy lint (scripts/deploy/policy-lint.mjs)" node scripts/deploy/policy-lint.mjs
fi

if [[ "$SKIP" != *" --skip-unit "* ]]; then
  shopt -s nullglob
  for f in tests/unit/A*/*.smoke.ts tests/unit/A*/*.smoke.tsx tests/unit/A*/*.unit.ts; do
    case "$(basename "$f")" in live.*) continue ;; esac
    case "$f" in tests/unit/A09/desk.pg.smoke.ts) continue ;; esac # needs Postgres: runs in the SQL phase via run_local.sh
    if [[ "$f" == *.tsx ]]; then step "unit $f" "${TSX[@]}" --import ./tests/unit/A12/css-stub.mjs "$f"
    else step "unit $f" "${TSX[@]}" "$f"; fi
  done
  shopt -u nullglob
fi

if [[ "$SKIP" != *" --skip-sql "* ]]; then
  sql_phase() {
    set -euo pipefail
    . tests/integration/pg.sh
    trap pg_cleanup EXIT
    pg_start
    echo "== A03 migrations x3 + behaviour.sql"; tests/unit/A03/run_local.sh
    echo "== A03 review-lease race"; tests/unit/A03/concurrency.sh
    echo "== A08 vote atomicity"; tests/unit/A08/concurrency.sh
    echo "== A09 desk unit + pg smoke"; tests/unit/A09/run_local.sh
    echo "== A13 discovery SQL"; tests/unit/A13/sql_discovery.sh
  }
  export -f sql_phase
  step "SQL suites A03/A08/A09/A13 (throwaway PostgreSQL 17)" bash -c sql_phase
fi

if [[ "$SKIP" != *" --skip-integration "* ]]; then
  step "integration S01-S27 (PostgreSQL 17 + PostgREST + routes)" tests/integration/run.sh
fi

echo
echo "=================================================================="
total=${#NAMES[@]}
echo "A18 run_all: $((total - FAILED))/$total steps passed, $FAILED failed"
for i in "${!NAMES[@]}"; do printf '  %-4s %4ss  %s\n' "${STATUS[$i]}" "${SECS[$i]}" "${NAMES[$i]}"; done
[ $FAILED -eq 0 ]
