#!/usr/bin/env bash
# LTSBiology (A16) full logical backup with pg_dump (schema + data), for disaster recovery. Contains EVERYTHING
# (including key hashes): store encrypted, never commit, never share. Requires direct Postgres access (5432/6543).
#   set -a; . /workspace/.ltsbiology-secrets.env; set +a; scripts/ops/backup_pg.sh [outdir]
set -euo pipefail
: "${SUPABASE_PROJECT_REF:?}" "${SUPABASE_DB_PASSWORD:?}"
out=${1:-./backups}; mkdir -p "$out"; chmod 700 "$out"
host=${SUPABASE_DB_HOST:-db.${SUPABASE_PROJECT_REF}.supabase.co}
f="$out/ltsbiology-$(date -u +%Y%m%dT%H%M%SZ).dump"
PGPASSWORD="$SUPABASE_DB_PASSWORD" pg_dump --format=custom --no-owner --no-privileges --schema=public \
  --host="$host" --port="${SUPABASE_DB_PORT:-5432}" --username="${SUPABASE_DB_USER:-postgres}" --dbname=postgres --file="$f"
chmod 600 "$f"
echo "backup written: $f ($(du -h "$f" | cut -f1))"
