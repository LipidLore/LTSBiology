# Test results

## A01 baseline (2026-12-02T11:27:21+01:00 Europe/Rome)

Environment: node v24.22.1, npm 11.21.1

- `npm ci --no-audit --no-fund` -> exit 0 (upstream lockfile: package-lock.json)
- `npm run build:vinext` (build_statements + build_data + vite build, Cloudflare/vinext target) -> exit 0, "Build complete."
  - build_data: cards.json 8.4 MB (56964 problems: 27346 core + 35456 MathOverflow), catalog.sql 37.2 MB
- `npx tsc --noEmit -p .` (run after build:vinext generated data/gen) -> exit 0, no errors
- `npm run build` (plain next build) -> FAIL (pre-existing upstream: Turbopack "Unknown module type" for content/letters/_README.md, 16 errors); not the production target
- `tsc` before data generation: 2 errors (missing data/gen/*.json, expected, git-ignored)
- Upstream unit test suites (tests/*.mjs, python, shell) NOT run in A01: they target upstream merger/Lean workflows; triage in A18.

## A02 (2026-12-02T11:40:44+01:00 Europe/Rome)
- `npx tsc --noEmit -p .` -> exit 0
- `npx tsx tests/unit/A02/contracts.smoke.ts` -> ALL PASS + EXTRA PASS (47 checks: citation validators for DOI/PMID/PMCID/ARXIV/BIORXIV/URL, SSRF blocklist (14 blocked forms), biosafety/PII pre-screen, deterministic comparator, cursors, contribution/vote/desk/register/proposal/flag validators, enum counts 8/10/7/6/6, taxonomy integrity)
- `npx tsx tests/unit/A02/api.smoke.ts` -> API ALL PASS (apiRoute, error JSON without leaks, 413/415/400/429, idempotency header, pagination)
- Task graph check (script): 20 tasks, dependencies equal spec, owned_files overlaps 0, multi-owned files 0
- Not run: `npm run build:vinext` (A02 adds no imported app code)
