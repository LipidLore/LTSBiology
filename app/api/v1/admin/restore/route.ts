import { ApiError, jsonResponse } from "@/lib/api";
import { LIMITS } from "@/lib/contracts/types";
import { utf8ByteLength } from "@/lib/contracts/validators";
import { adminDb, adminRoute, auditAdmin } from "@/lib/admin/route";
import { annotateWithDb, parseSnapshot } from "@/lib/admin/export";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/admin/restore?dry_run=true (A16). Body: the NDJSON snapshot (`application/x-ndjson`, <= 5 MiB).
 * dry_run (default true): validates the file and reports what would happen; writes nothing except the audit row.
 * dry_run=false (OWNER only): restores the catalogue through the idempotent `ltsb_import_problems`; agent-authored,
 * append-only history is never rewritten through the API (pg-level runbook: docs/operations/RUNBOOK.md).
 */
export const POST = adminRoute(async (ctx) => {
  const dryRun = ctx.url.searchParams.get("dry_run") !== "false";
  if (!dryRun && ctx.auth.role !== "OWNER") throw new ApiError("FORBIDDEN", "Owner role required.");
  const ct = ctx.req.headers.get("content-type") ?? "";
  if (!/^application\/(x-ndjson|json)(\s*;.*)?$/i.test(ct)) throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/x-ndjson.");
  const declared = Number(ctx.req.headers.get("content-length") ?? "0");
  if (declared > LIMITS.MAX_ADMIN_IMPORT_BYTES) throw new ApiError("PAYLOAD_TOO_LARGE", "Snapshot exceeds 5 MiB.");
  const text = await ctx.req.text();
  if (utf8ByteLength(text) > LIMITS.MAX_ADMIN_IMPORT_BYTES) throw new ApiError("PAYLOAD_TOO_LARGE", "Snapshot exceeds 5 MiB.");
  const { plan, problems } = parseSnapshot(text);
  await annotateWithDb(plan, problems);
  const valid = plan.format_ok && plan.errors.length === 0 && !plan.secrets_detected && plan.excluded_tables_present.length === 0;
  if (dryRun) {
    await auditAdmin(ctx, "RESTORE_DRY_RUN", { type: "snapshot", id: "upload" }, { valid, counts: plan.counts });
    return jsonResponse({ dry_run: true, valid, plan }, { requestId: ctx.requestId });
  }
  if (!valid) throw new ApiError("VALIDATION_FAILED", "Snapshot failed validation; run with dry_run=true for the report.");
  const imported = problems.length ? await adminDb().importProblems("ADMIN", ctx.auth.userId, problems) : { inserted: 0, updated: 0, total: 0 };
  await auditAdmin(ctx, "RESTORE_CATALOGUE", { type: "snapshot", id: "upload" }, { imported });
  return jsonResponse({ dry_run: false, valid, plan, imported, not_restored_via_api: plan.requires_runbook }, { requestId: ctx.requestId });
});
