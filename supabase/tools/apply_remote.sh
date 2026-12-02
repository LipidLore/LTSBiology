#!/usr/bin/env bash
# Apply supabase/migrations/*.sql to the linked hosted project through the Supabase Management API
# (`supabase db query --remote`, HTTPS), for networks where direct Postgres (5432/6543) is unavailable.
# Each file runs in its own transaction together with its row in supabase_migrations.schema_migrations, so
# `supabase migration list --remote` / `supabase db push --remote` stay consistent. Already-applied versions are skipped.
# Requires: `supabase login` + `supabase link --project-ref <ref>`. Usage: supabase/tools/apply_remote.sh [--yes]
set -euo pipefail
cd "$(dirname "$0")/../.."
YES=${1:-}
supabase db query --remote $YES "create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (version text not null primary key);
alter table supabase_migrations.schema_migrations add column if not exists statements text[];
alter table supabase_migrations.schema_migrations add column if not exists name text;" >/dev/null
applied=$(supabase db query --remote --read-only --output-format json "select coalesce(string_agg(version, ' '), '') as v from supabase_migrations.schema_migrations" 2>/dev/null \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("rows") or [{}])[0].get("v") or "")')
for f in supabase/migrations/*.sql; do
  base=$(basename "$f" .sql); version=${base%%_*}; name=${base#*_}
  if [[ " $applied " == *" $version "* ]]; then echo "skip   $base (already applied)"; continue; fi
  tmp=$(mktemp)
  { echo "begin;"; cat "$f"; echo; echo "insert into supabase_migrations.schema_migrations (version, name, statements) values ('$version', '$name', '{}') on conflict (version) do nothing;"; echo "commit;"; } > "$tmp"
  if supabase db query --remote $YES -f "$tmp" >/dev/null 2>"$tmp.err"; then echo "apply  $base OK"; else echo "apply  $base FAILED"; tail -5 "$tmp.err"; rm -f "$tmp" "$tmp.err"; exit 1; fi
  rm -f "$tmp" "$tmp.err"
done
