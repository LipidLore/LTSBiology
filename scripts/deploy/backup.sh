#!/usr/bin/env bash
# LTSBiology database backup (A19). Supabase Free has NO platform backups: run this weekly and before every migration.
# Output goes to $LTSB_BACKUP_DIR (default ~/ltsb-backups; keep it OUTSIDE the repository).
# Uses SUPABASE_DB_URL (from your shell or secrets manager; never committed) with pg_dump, or falls back to
# `supabase db dump --remote` when you are logged in and the project is linked.
set -euo pipefail
dir="${LTSB_BACKUP_DIR:-$HOME/ltsb-backups}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$dir"
umask 077
if [[ -n "${SUPABASE_DB_URL:-}" ]]; then
  pg_dump "$SUPABASE_DB_URL" --no-owner --no-privileges --schema=public --schema=ltsb_private \
    --exclude-table-data=ltsb_private.aqs_attempts --format=custom --file "$dir/ltsb-$stamp.dump"
  out="$dir/ltsb-$stamp.dump"
else
  supabase db dump --remote --schema public,ltsb_private --file "$dir/ltsb-schema-$stamp.sql"
  supabase db dump --remote --schema public,ltsb_private --data-only --use-copy \
    --exclude ltsb_private.aqs_attempts --file "$dir/ltsb-data-$stamp.sql"
  out="$dir/ltsb-data-$stamp.sql (+ schema)"
fi
echo "backup written: $out"
# keep the newest 24 files
ls -1t "$dir"/ltsb-* 2>/dev/null | tail -n +25 | xargs -r rm -f --
