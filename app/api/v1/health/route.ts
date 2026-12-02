import { apiRoute, jsonResponse } from "@/lib/api";
import { CONTRACT_VERSION } from "@/lib/contracts/types";
import { probeDb } from "@/worker/health";

// A19 (preparation) ships this real health check so the empty-shell deploy and the keep-alive cron work from day one.
// Task A06 owns this path by contract: it may extend the body, but must keep the DB query and the no-leak behaviour.
export const dynamic = "force-dynamic";

/**
 * GET /api/v1/health
 * 200 { status: "ok", service, timestamp, db: "ok" }          database reachable
 * 200 { status: "degraded", ..., db: "unconfigured" }         Worker is up but Supabase secrets are not set yet
 * 503 { status: "down", ..., db: "error" }                    database unreachable (never any detail about why)
 * Never cached, never contains secrets, URLs, error messages or stack traces.
 */
export const GET = apiRoute(async ({ requestId }) => {
  const probe = await probeDb();
  const status = probe.db === "ok" ? "ok" : probe.db === "unconfigured" ? "degraded" : "down";
  const now = new Date().toISOString();
  return jsonResponse(
    {
      status,
      service: "ltsbiology",
      timestamp: now,
      time: now, // alias required by docs/architecture/API_CONTRACT.md
      contract_version: CONTRACT_VERSION,
      db: probe.db,
      migrations: probe.migrations,
      db_latency_ms: probe.latency_ms,
    },
    { status: status === "down" ? 503 : 200, requestId, cache: "no-store", headers: status === "down" ? { "retry-after": "30" } : undefined },
  );
});
