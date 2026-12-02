#!/usr/bin/env bash
# A18 helper (source it): throwaway PostgreSQL 17 cluster on a private Unix socket, destroyed by `pg_cleanup`.
#   . tests/integration/pg.sh; pg_start; ...; (pg_cleanup runs from the caller's EXIT trap)
# Exports PGHOST, PGPORT, PGUSER=postgres and PATH with the PG 17 binaries first. Never listens on TCP.

pg_find_bin() {
  if [ -z "${PG_BIN:-}" ]; then
    if [ -x /usr/lib/postgresql/17/bin/initdb ]; then PG_BIN=/usr/lib/postgresql/17/bin
    elif command -v pg_config >/dev/null; then PG_BIN="$(pg_config --bindir)"
    else echo "PostgreSQL 17 binaries not found (set PG_BIN)" >&2; return 2; fi
  fi
  local major
  major="$("$PG_BIN/postgres" --version | sed -E 's/.* ([0-9]+)(\.[0-9]+)?.*/\1/')"
  if [ "$major" != "17" ]; then echo "PostgreSQL 17 required (found $major at $PG_BIN)" >&2; return 2; fi
  export PG_BIN
}

pg_free_port() { node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }

pg_start() {
  pg_find_bin || return $?
  PG_TMP="$(mktemp -d "${TMPDIR:-/tmp}/ltsb-a18-XXXXXX")"
  chmod 700 "$PG_TMP"
  local port; port="$(pg_free_port)"
  "$PG_BIN/initdb" -D "$PG_TMP/data" -U postgres -A trust -E UTF8 --locale=C.UTF-8 --no-sync >/dev/null
  "$PG_BIN/pg_ctl" -D "$PG_TMP/data" -l "$PG_TMP/postgres.log" -w \
    -o "-c listen_addresses='' -k $PG_TMP -p $port -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=120" start >/dev/null
  export PGHOST="$PG_TMP" PGPORT="$port" PGUSER=postgres PG_TMP
  export PATH="$PG_BIN:$PATH"
}

pg_cleanup() {
  if [ -n "${PG_TMP:-}" ] && [ -d "$PG_TMP" ]; then
    "$PG_BIN/pg_ctl" -D "$PG_TMP/data" -m immediate stop >/dev/null 2>&1 || true
    if [ "${KEEP_TMP:-0}" = "1" ]; then echo "kept $PG_TMP"; else rm -rf "$PG_TMP"; fi
    PG_TMP=""
  fi
}

# Create a database with the Supabase stub + every migration applied (fails loudly on any SQL error).
pg_create_ltsb_db() {
  local db="$1" n=0 f
  psql -X -q -d postgres -c "create database $db" >/dev/null
  psql -X -q -v ON_ERROR_STOP=1 -d "$db" -f tests/unit/A03/supabase_stub.sql >/dev/null
  psql -X -q -v ON_ERROR_STOP=1 -d "$db" -f tests/integration/sql/platform.sql >/dev/null
  for f in supabase/migrations/*.sql; do
    psql -X -q -v ON_ERROR_STOP=1 -d "$db" --single-transaction -f "$f" >"$PG_TMP/migrate.log" 2>&1 || { cat "$PG_TMP/migrate.log" >&2; echo "migration failed: $f" >&2; return 1; }
    n=$((n + 1))
  done
  echo "$n"
}
