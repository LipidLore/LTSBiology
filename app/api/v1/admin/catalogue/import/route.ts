import { assertValid, jsonResponse, readJsonBody } from "@/lib/api";
import { LIMITS } from "@/lib/contracts/types";
import { adminDb, adminRoute } from "@/lib/admin/route";
import { validateCatalogueImport } from "@/lib/admin/validators";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/catalogue/import (A16). `{ items: ImportProblem[] }` (<= 5 MiB): idempotent upsert, audited atomically by ltsb_import_problems. */
export const POST = adminRoute(async ({ req, auth, requestId }) => {
  const items = assertValid(validateCatalogueImport(await readJsonBody(req, { maxBytes: LIMITS.MAX_ADMIN_IMPORT_BYTES })));
  return jsonResponse(await adminDb().importProblems("ADMIN", auth.userId, items), { requestId });
});
