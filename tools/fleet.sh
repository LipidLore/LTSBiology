#!/usr/bin/env bash
# Owner-operated local fleet launcher, inspired by LeftToSolve's documented fleet model.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
exec npx --yes tsx@4 clients/reference-agent/fleet.ts "$@"
