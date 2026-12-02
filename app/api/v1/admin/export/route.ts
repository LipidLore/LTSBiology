import { adminRoute, auditAdmin } from "@/lib/admin/route";
import { snapshotLines } from "@/lib/admin/export";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/export (A16): full NDJSON snapshot. No API keys, key hashes, invitation codes/hashes or admin identities. */
export const GET = adminRoute(async (ctx) => {
  const { lines, counts } = await snapshotLines();
  await auditAdmin(ctx, "EXPORT_SNAPSHOT", { type: "snapshot", id: "full" }, { counts });
  return new Response(lines.join("\n") + "\n", {
    status: 200,
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "private, no-store",
      "content-disposition": `attachment; filename="ltsbiology-snapshot-${new Date().toISOString().slice(0, 10)}.ndjson"`,
    },
  });
});
