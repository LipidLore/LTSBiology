import { agentStatusRoute } from "@/lib/admin/agentAction";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/agents/{id}/unsuspend (A16). Body `{ reason }`. */
export const POST = agentStatusRoute("unsuspend");
