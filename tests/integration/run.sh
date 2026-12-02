#!/usr/bin/env bash
# A18 integration runner: throwaway PostgreSQL 17 cluster + all supabase/migrations + real PostgREST (the same HTTP layer
# Supabase puts in front of Postgres), then the 27-scenario suite driving the real Next.js App Router route handlers.
# Everything lives under a private temp dir and is destroyed on exit (success, failure or Ctrl-C). No TCP port is opened
# for Postgres; PostgREST listens on 127.0.0.1 only. No secrets: keys and the JWT secret are random per run.
#
#   tests/integration/run.sh                  # uses /usr/lib/postgresql/17/bin (or PG_BIN), downloads PostgREST once
#   PG_BIN=/path/to/pg17/bin POSTGREST_BIN=/path/to/postgrest tests/integration/run.sh
#   KEEP_TMP=1 tests/integration/run.sh       # keep the cluster dir + logs for debugging (never the default)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
. tests/integration/pg.sh

POSTGREST_VERSION=${POSTGREST_VERSION:-v16.6}
POSTGREST_SHA256=${POSTGREST_SHA256:-335ea29f00145705fb569b1268b9c8e53d062f8f6f9188192e92ea3781d2dca1}
if [ -z "${POSTGREST_BIN:-}" ]; then
  CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/ltsb-tests/postgrest-$POSTGREST_VERSION"
  POSTGREST_BIN="$CACHE/postgrest"
  if [ ! -x "$POSTGREST_BIN" ]; then
    case "$(uname -m)" in x86_64) arch=x86-64 ;; aarch64|arm64) arch=aarch64 ;; *) echo "unsupported arch" >&2; exit 2 ;; esac
    mkdir -p "$CACHE"
    echo "downloading PostgREST $POSTGREST_VERSION ($arch)"
    curl -fsSL -o "$CACHE/pgrst.tar.xz" "https://github.com/PostgREST/postgrest/releases/download/$POSTGREST_VERSION/postgrest-$POSTGREST_VERSION-linux-static-$arch.tar.xz"
    if [ "$arch" = "x86-64" ]; then echo "$POSTGREST_SHA256  $CACHE/pgrst.tar.xz" | sha256sum -c - >/dev/null; fi
    tar -xJf "$CACHE/pgrst.tar.xz" -C "$CACHE"
    rm -f "$CACHE/pgrst.tar.xz"
  fi
fi

PGRST_PID=""
cleanup() {
  local code=$?
  trap - EXIT INT TERM
  if [ -n "$PGRST_PID" ]; then kill "$PGRST_PID" 2>/dev/null || true; wait "$PGRST_PID" 2>/dev/null || true; fi
  pg_cleanup
  exit $code
}
trap cleanup EXIT INT TERM

pg_start
DB=ltsb_a18
n="$(pg_create_ltsb_db "$DB")"
echo "postgres $("$PG_BIN/postgres" --version | awk '{print $3}') ready on a private socket; $n migrations applied"

JWT_SECRET="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
PGRST_PORT="$(pg_free_port)"; PGRST_ADMIN_PORT="$(pg_free_port)"
PGRST_DB_URI="postgres://authenticator@/$DB?host=$PG_TMP&port=$PGPORT" \
PGRST_DB_SCHEMAS=public PGRST_DB_ANON_ROLE=anon PGRST_JWT_SECRET="$JWT_SECRET" \
PGRST_DB_POOL=30 PGRST_DB_MAX_ROWS=1000 PGRST_SERVER_HOST=127.0.0.1 PGRST_SERVER_PORT="$PGRST_PORT" \
PGRST_ADMIN_SERVER_PORT="$PGRST_ADMIN_PORT" PGRST_LOG_LEVEL=error PGRST_DB_CHANNEL_ENABLED=false \
  "$POSTGREST_BIN" >"$PG_TMP/postgrest.log" 2>&1 &
PGRST_PID=$!
for _ in $(seq 1 150); do
  curl -fs "http://127.0.0.1:$PGRST_ADMIN_PORT/ready" >/dev/null 2>&1 && break
  sleep 0.1
done
curl -fs "http://127.0.0.1:$PGRST_ADMIN_PORT/ready" >/dev/null || { cat "$PG_TMP/postgrest.log" >&2; echo "PostgREST did not become ready" >&2; exit 1; }
echo "$("$POSTGREST_BIN" --version | head -1) ready on 127.0.0.1:$PGRST_PORT"

export A18_DB="$DB" A18_PGRST_URL="http://127.0.0.1:$PGRST_PORT" A18_JWT_SECRET="$JWT_SECRET"
npx --yes tsx@4 tests/integration/scenarios.ts
