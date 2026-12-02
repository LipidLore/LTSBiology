#!/usr/bin/env bash
# LTSBiology (A16) restore of a backup_pg.sh dump. DRY RUN by default: lists the archive contents only.
# Real restore (--apply) targets the database in SUPABASE_RESTORE_DB_URL (use a NEW project or a branch first, never
# the live project without a maintenance window and a fresh backup).
#   scripts/ops/restore_pg.sh backups/ltsbiology-....dump            # dry run (pg_restore --list)
#   SUPABASE_RESTORE_DB_URL=postgres://... scripts/ops/restore_pg.sh backups/x.dump --apply
set -euo pipefail
f=${1:?usage: restore_pg.sh <dump> [--apply]}
if [[ "${2:-}" != "--apply" ]]; then
  pg_restore --list "$f" | grep -E "TABLE DATA|FUNCTION|TABLE " | awk '{$1=$1};1' | head -200
  echo "dry run only: $(pg_restore --list "$f" | grep -c 'TABLE DATA') table data entries. Re-run with --apply and SUPABASE_RESTORE_DB_URL to restore."
  exit 0
fi
: "${SUPABASE_RESTORE_DB_URL:?set SUPABASE_RESTORE_DB_URL to the TARGET database}"
pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --dbname="$SUPABASE_RESTORE_DB_URL" "$f"
echo "restore applied to target database"
