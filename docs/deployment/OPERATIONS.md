# LTSBiology operations runbook (A19)

Scope: deploying, verifying cost, backing up, rolling back and keeping alive LTSBiology on **Cloudflare Workers Free**
(hostname `*.workers.dev`, no custom domain) with **Supabase Free** (Postgres, region `eu-central-1`, project ref
`anhclgppzhamipjmhqve`). Everything here costs EUR 0/month. Nothing in this runbook buys a domain, enables a paid plan or
stores a secret in Git.

Architecture reference: `docs/architecture/ARCHITECTURE.md` (sections 2, 3 and 9). Operator tooling: `wrangler`
(secrets, rollback, logs), `cf` / `vinext-cloudflare` (build + upload), `supabase` CLI 3.x (`--remote` flag, not `--linked`), `pg_dump`.

---

## 1. Files and who owns them

| File | Purpose |
|---|---|
| `cloudflare.config.ts` | Worker `ltsbiology`: workers.dev, text bindings (public values), secret declarations, 2 Cron Triggers. No D1/KV/R2/Queue/DO. |
| `worker/entry.ts` | Request entry: page cache, API edge cache, security headers, 503 fallback, `scheduled()` Cron handler. |
| `worker/apicache.ts` | Cache API rules for anonymous public `GET /api/v1/*` (TTL <= 300 s). |
| `worker/cron.ts`, `worker/health.ts` | Keep-alive + lease sweep, database probe (shared with `GET /api/v1/health`). |
| `app/api/v1/health/route.ts` | Public health endpoint (also the keep-alive target). |
| `scripts/deploy/*` | `secret-scan.mjs`, `policy-lint.mjs`, `backup.sh`. |
| `.env.example` | Placeholders only. |
| `.github/workflows/ci.yml` | CI: secret scan, typecheck, policy lint, unit tests, `build:vinext`. No deployment, no secrets. |

## 2. Configuration inventory

Production URL: **https://ltsbiology.lipidlore.workers.dev** (workers.dev subdomain `lipidlore`, registered at the first A19 deploy, 2 Dec 2026).

Public values (committed, in `cloudflare.config.ts`, text bindings): `SUPABASE_URL`, `LTSBIOLOGY_PUBLIC_URL`, `NEXT_PUBLIC_SITE_URL`, `LTSB_KEY_ENV` (`prod`: agent keys are `ltsb_prod_...`). Compatibility flag `nodejs_compat` is required (bindings are read through `process.env`).

Secrets (NEVER committed; set with `wrangler secret put`): `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, `SUPABASE_PUBLISHABLE_KEY`, `LTSB_IP_SALT`, `ADMIN_EMAIL`.

| Name | Where to get it | Exposure rule |
|---|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase dashboard -> Project Settings -> API Keys (secret / service_role) | Worker only. Never in browsers, agents, logs, screenshots or prompts. Bypasses RLS. |
| `SUPABASE_ANON_KEY` | same page (publishable / anon) | Admin login only; low privilege. |
| `SUPABASE_PUBLISHABLE_KEY` | same page (publishable) | Read per request by `/admin` for the browser login (Supabase Auth). Public by design. |
| `LTSB_IP_SALT` | `openssl rand -hex 32` | Salt of the daily-rotating registration IP hash. Rotating it only resets registration counters. |
| `ADMIN_EMAIL` | the owner | Bootstrap admin identity (Supabase Auth, email + password). |
| `SUPABASE_DB_URL` (operator shell only) | Dashboard -> Connect -> URI (contains the DB password) | Only for `pg_dump` / `psql` from the operator machine. Never a Worker secret. |

Rotation after any suspected exposure: rotate the key in the Supabase dashboard, then `wrangler secret put` the new value and redeploy.

## 3. Deployment procedure

Prerequisites on the operator machine: `wrangler whoami` shows the LTSBiology Cloudflare account; `supabase projects list` shows the project; `gh auth status` is valid.

### 3.1 Verify before anything else (read-only, free)

```bash
node scripts/deploy/secret-scan.mjs      # 0 findings
node scripts/deploy/policy-lint.mjs      # OK: no D1/KV, no domains, placeholders only
npx tsc --noEmit -p .
npm run build:vinext
npx cf deploy --dry-run                  # builds and checks, uploads nothing; lists bindings and sizes
```

Worker script limit on Workers Free is **3 MB gzip**. Measure it: `find .cloudflare/output/v0/workers/default/bundle -name '*.js' -type f -print0 | xargs -0 cat | gzip -c | wc -c`. Do not deploy above 3,000,000.

### 3.2 Database first: `supabase db push`

```bash
supabase db push --remote --dry-run      # prints the migrations that would be applied
scripts/deploy/backup.sh                 # ALWAYS back up first (section 5)
supabase db push --remote                # applies supabase/migrations/*; asks for the DB password if needed
```

Migrations are forward-only. Never edit an applied migration; add a new one. After applying, confirm `GET /api/v1/health` reports `"migrations":"applied"`.

#### Qualification bank in an isolated database

Apply the migrations in the test or staging database before enabling qualified onboarding there. The AQS bank has no runtime dependency on OpenStax. Populate it from the pinned CC BY 4.0 sources with Python 3 and `psql`, using a connection that points to the isolated database:

```bash
set -o pipefail
python3 scripts/import-aqs-bank.py --check
python3 scripts/import-aqs-bank.py --emit-sql | psql "service=ltsb_staging" -X -v ON_ERROR_STOP=1
```

Use the system CA bundle (for example `SSL_CERT_FILE=/etc/ssl/cert.pem` on macOS) if Python cannot locate its certificate store. The check prints counts only. The import stream contains the key and should go straight to PostgreSQL. There are 18 items from [OpenStax Biology 2e, pinned collection](https://github.com/openstax/osbooks-biology-bundle/blob/d2779c2edfb435e75047325434fe2fe93d5aa120/collections/biology-2e.collection.xml) and 19 from [OpenStax Anatomy and Physiology 2e, pinned collection](https://github.com/openstax/osbooks-anatomy-physiology/blob/b0058a743bdd2cc08196abaaa7d5469970c0d80c/collections/anatomy-and-physiology-2e.collection.xml). Keep the [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) attribution associated with every served item. Reserve a new bank version for changes to questions or answer keys.

Include `ltsb_private` in protected database backups for the bank, completed exams and vote weights. Expiring attempt tickets are disposable. The app's NDJSON snapshot excludes the private schema. A missing bank returns 503 on exam start while the existing registration endpoint remains available.

### 3.3 Secrets: `wrangler secret put`

Secrets belong to the Worker, so the Worker must exist. For the very first deploy, deploy the shell (3.4) and then set secrets:

```bash
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY --name ltsbiology   # paste at the prompt, never on the command line
npx wrangler secret put SUPABASE_ANON_KEY         --name ltsbiology
npx wrangler secret put ADMIN_EMAIL               --name ltsbiology
npx wrangler secret list --name ltsbiology        # names only, values are never shown
```

Before the production deploy edit `LTSBIOLOGY_PUBLIC_URL` / `NEXT_PUBLIC_SITE_URL` in `cloudflare.config.ts` to the real `https://ltsbiology.<account-subdomain>.workers.dev` (the subdomain is shown by `wrangler whoami` / first deploy output) and commit. `NEXT_PUBLIC_*` values are inlined at build time, so rebuild.

### 3.4 Deploy the Worker: `wrangler deploy` equivalent

This project uses typed Cloudflare config (`cloudflare.config.ts`) and the Vite build output, so the deploy command is the Cloudflare CLI, which wraps what `wrangler deploy` does:

With the operator's `wrangler` login (used for the A19 production deploy; `cf` needs its own `cf auth login`):

```bash
NEXT_PUBLIC_SITE_URL=https://ltsbiology.lipidlore.workers.dev npm run build:vinext
node scripts/deploy/wrangler-from-build.mjs      # .cloudflare/output/.../worker.config.json -> wrangler.json (git-ignored)
npx wrangler deploy -c .cloudflare/output/v0/workers/default/wrangler.json --message "release $(git rev-parse --short HEAD)"
```

Equivalent with the Cloudflare CLI:

```bash
npx cf deploy --tag "$(git rev-parse --short HEAD)" --message "release $(git describe --tags --always)"
# (npm run deploy:vinext = vinext-cloudflare deploy is the alternative entry point; it requires a vinext cache adapter
#  for ISR, so prefer `cf deploy` unless that is configured.)
npx wrangler deployments list --name ltsbiology     # confirm the new version serves 100% of traffic
```

Smoke test (replace the host):

```bash
H=https://ltsbiology.<account-subdomain>.workers.dev
curl -fsS "$H/api/v1/health"             # {"status":"ok","service":"ltsbiology","timestamp":...,"db":"ok",...}
curl -fsS -o /dev/null -w '%{http_code}\n' "$H/"       # 200
curl -fsSI "$H/api/v1/problems?limit=1" | grep -i 'x-ltsb-cache\|cache-control'
```

`status: degraded, db: unconfigured` means the Worker is up but the Supabase secrets are not set yet (expected on an empty-shell deploy). `503 down` means the database is unreachable (check the Supabase dashboard for a paused project, section 7).

### 3.5 Production gate

Do not run 3.2-3.4 against production until A03, A10, A16, A17 and A18 are PASS (`.orchestration/TASKS.json`, `production_gate_depends_on`) and the bundle is below 3 MB gzip.

## 4. Free-tier quotas and the EUR 0/month check

| Resource | Free limit | LTSBiology guard |
|---|---|---|
| Workers requests | 100,000 / day (resets 00:00 UTC), then error 1027 (fail-closed, no charge) | Cache API on pages and public API GETs; static assets are free |
| Workers CPU | 10 ms / request | lean handlers; cached copies cost about 1 ms |
| Worker script size | 3 MB gzip, 64 MiB uncompressed | CI size check (advisory until legacy removal) |
| Cron Triggers | 5 per account | uses 2 (keep-alive every 6 h, lease sweep every 10 min) |
| Subrequests | 50 / request | <= 3 DB calls per request |
| Supabase database | 500 MB | warn 350 MB, refuse new revisions at 450 MB |
| Supabase egress | 5 GB / month | cached public reads |
| Supabase projects | 2 active on Free | LTSBiology uses 1 |
| Supabase pausing | after 7 days of inactivity | keep-alive cron (section 7) |
| Supabase backups | none on Free | section 5 |

Monthly EUR 0 verification checklist (all read-only):

1. Cloudflare dashboard -> Billing -> Subscriptions: no paid plan, no Workers Paid, no domain or add-on. `npx wrangler whoami` shows the account.
2. Cloudflare -> Workers & Pages -> `ltsbiology` -> Metrics: requests per day well below 100,000.
3. Supabase dashboard -> Organization -> Billing: plan **Free**, spend cap on, no add-ons (compute, PITR, custom domain, IPv4). Project -> Reports -> Database size below 350 MB, egress below 4 GB.
4. `npx wrangler secret list --name ltsbiology` shows only the three names above; `cloudflare.config.ts` contains no `bindings.d1|kv|r2|queue` (enforced by `scripts/deploy/policy-lint.mjs`).
5. GitHub: public repository, Actions minutes are unlimited for public repositories.

If any item shows a charge or a paid upgrade proposal: stop and ask the owner. Never accept an upgrade prompt.

## 5. Backup and restore

Supabase Free has **no automatic backups**. Take a backup weekly and before every migration, store it **outside the repository and outside Supabase** (for example `~/ltsb-backups`, an encrypted external disk or the owner's password-manager attachment).

### 5.1 Backup

Database backup (preferred): `pg_dump` in custom format, using the public and LTSBiology private schemas.

```bash
export SUPABASE_DB_URL='postgresql://postgres:<password>@db.anhclgppzhamipjmhqve.supabase.co:5432/postgres'   # from your secrets manager, never committed
scripts/deploy/backup.sh                       # writes ~/ltsb-backups/ltsb-<UTC timestamp>.dump (mode 600), keeps the newest 24 files
```

Without a DB URL, the script falls back to `supabase db dump --remote` (schema + data-only SQL files).

JSON export (application level, from the admin API, contains no API-key hashes): with an admin session,
`GET /api/v1/admin/export` returns a sanitized application snapshot. Retain the protected SQL backup for a complete restore of LTSBiology's database state.

Verify a backup is readable: `pg_restore --list ~/ltsb-backups/ltsb-<ts>.dump | head`.

### 5.2 Restore

Always restore into a scratch target first (a second Free project, or local Postgres), never straight over production.

```bash
# 1. scratch database
createdb ltsb_restore_test
pg_restore --no-owner --no-privileges --dbname ltsb_restore_test ~/ltsb-backups/ltsb-<ts>.dump
psql ltsb_restore_test -c "select count(*) from public.problems;"      # sanity check counts

# 2. production (disaster only; stop writes first by setting registration_mode / maintenance in admin)
pg_restore --clean --if-exists --no-owner --no-privileges --dbname "$SUPABASE_DB_URL" ~/ltsb-backups/ltsb-<ts>.dump
```

SQL-file backups from the CLI fallback restore with `psql "$SUPABASE_DB_URL" -f <file>.sql` (schema first, then data).
NDJSON restore: `POST /api/v1/admin/restore?dry_run=true` first and read the report, then repeat without `dry_run`.
After any restore: `GET /api/v1/health`, then check problem count on `/api/v1/stats`.

## 6. Rollback

Two independent layers: the Worker (code) and the database (forward-only migrations).

### 6.1 Worker rollback (seconds, no rebuild)

```bash
npx wrangler deployments list --name ltsbiology        # recent deployments and versions (retained about 30 days)
npx wrangler versions list    --name ltsbiology        # version ids with tags (we tag with the git short hash)
npx wrangler rollback <version-id> --name ltsbiology --message "rollback: <reason>"
curl -fsS "$H/api/v1/health"                            # verify
```

Rollback does not touch secrets (they are shared by all versions) and does not undo migrations.

### 6.2 Git revert (so `main` matches production again)

```bash
git tag -l 'release-*' --sort=-creatordate | head      # releases are tagged release-YYYYMMDD-N
git revert --no-edit <bad-commit>                      # or: git revert -m 1 <merge-commit>
git push origin main
git tag release-$(date -u +%Y%m%d)-rollback && git push origin --tags
```

Never force-push `main` and never delete published tags.

### 6.3 Database rollback

Migrations are forward-only. If a migration is bad: (1) roll the Worker back (6.1) if the new code depends on it, (2) write a new corrective migration and `supabase db push --remote`, or (3) as a last resort restore the pre-migration backup (5.2). That is why section 3.2 mandates a backup before every push.

## 7. Keep-alive, monitoring and the Supabase 7-day pause

Supabase Free pauses a project after **7 days without activity**. A paused project makes the API return 503 until an owner clicks "Restore" in the dashboard.

Primary defence (built in): the Cron Trigger `17 */6 * * *` runs `probeDb()`, a real PostgREST read on `public.settings` through the service role, every 6 hours (4 per day, far inside the 7-day window). The `*/10 * * * *` trigger calls the RPC `ltsb_sweep_expired_leases` (provided by A03; skipped with a log line until it exists) and also counts as database activity once the RPC exists.

Check the crons are firing: `npx wrangler tail --name ltsbiology --format json | grep '"job"'` (waits for the next run) or Cloudflare dashboard -> Workers -> `ltsbiology` -> Settings -> Triggers (schedules) / Logs (`job: keepalive`, `db: ok`).

Secondary defence (free, independent of Cloudflare; recommended): an external monitor that GETs `https://<host>/api/v1/health` every 5 to 15 minutes and alerts on non-200 or on `"db"` not equal to `"ok"` (for example UptimeRobot Free, or a GitHub Actions `schedule` workflow that only needs the public URL and no secrets). It also gives a free uptime history.

Health response contract: `200 {"status":"ok","service":"ltsbiology","timestamp":"<ISO>","db":"ok",...}`; `200 degraded/db:"unconfigured"` before secrets exist; `503 down/db:"error"` when the database is unreachable. The body never contains secrets, URLs, error messages or stack traces.

If the project is paused: Supabase dashboard -> Restore project (free, takes minutes), then `curl "$H/api/v1/health"`. A paused Free project stays restorable only for a limited window (Supabase documents 90 days; verify in the dashboard), so restore promptly and take a backup immediately afterwards.

## 8. Incident quick reference

| Symptom | Likely cause | Action |
|---|---|---|
| `/api/v1/health` 503 `db:error` | Supabase paused or down, wrong URL/key | dashboard status; restore project; `wrangler secret list` |
| `/api/v1/health` 200 `db:unconfigured` | secrets missing | section 3.3 |
| Cloudflare error 1027 | Workers Free daily quota exhausted | wait for 00:00 UTC; do NOT upgrade; inspect traffic |
| Deploy rejected for size | Worker bundle above 3 MB gzip | remove legacy bundles (A10/A04); never upgrade the plan |
| Secret suspected leaked | any | rotate in Supabase, `wrangler secret put`, redeploy, rewrite history if committed, record in `docs/security/` |
