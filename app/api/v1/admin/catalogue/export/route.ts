import { jsonResponse } from "@/lib/api";
import { adminRoute, auditAdmin } from "@/lib/admin/route";
import { catalogueItems } from "@/lib/admin/export";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/catalogue/export (A16): problems (ImportProblem shape, re-importable), disciplines, collections. */
export const GET = adminRoute(async (ctx) => {
  const cat = await catalogueItems();
  await auditAdmin(ctx, "EXPORT_CATALOGUE", { type: "problems", id: "catalogue" }, { problems: cat.items.length });
  return jsonResponse({ format: "ltsbiology-catalogue/1", generated_at: new Date().toISOString(), ...cat }, {
    requestId: ctx.requestId, headers: { "content-disposition": 'attachment; filename="ltsbiology-catalogue.json"' },
  });
});
