import { ApiError, assertValid, jsonResponse, readJsonBody } from "@/lib/api";
import { adminDb, adminRoute, auditAdmin } from "@/lib/admin/route";
import { screenPublicText } from "@/lib/safety";
import type { Json } from "@/lib/db/client";
import { isProblemId, validateProblemStatus } from "@/lib/admin/validators";

export const dynamic = "force-dynamic";

/**
 * PUT /api/v1/admin/problems/{id}/status (A16). Body `{ status, note, resolution_note? }`: manual override with note.
 * `ltsb_set_problem_status` writes `problem_status_history` atomically; the route appends the request-level audit row.
 */
export const PUT = adminRoute<{ id: string }>(async (ctx) => {
  if (!isProblemId(ctx.params.id)) throw new ApiError("NOT_FOUND", "Unknown problem.");
  const b = assertValid(validateProblemStatus(await readJsonBody(ctx.req)));
  const screen = screenPublicText(b.note, b.resolution_note, JSON.stringify(b.evidence));
  if (screen.decision !== "ALLOW") throw new ApiError("BIOSAFETY_BLOCKED", screen.message ?? "Public text not permitted.");
  const res = await adminDb().setProblemStatus({
    actorType: "ADMIN", actorId: ctx.auth.userId, problemId: ctx.params.id, status: b.status, reason: b.note, resolutionNote: b.resolution_note,
    evidence: b.evidence as unknown as Json[],
  });
  const audited = await auditAdmin(ctx, "SET_PROBLEM_STATUS", { type: "problem", id: ctx.params.id }, { status: b.status, previous_status: res.previous_status ?? null, note: b.note });
  return jsonResponse({ ...res, audited }, { requestId: ctx.requestId });
});
