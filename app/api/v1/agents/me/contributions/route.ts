import { apiRoute, jsonResponse } from "@/lib/api";
import { agentRateLimit, authDeps, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { allowParams, Query, strParam } from "@/lib/read";
export const dynamic = "force-dynamic";
export const GET = apiRoute<Record<string, string>, AuthenticatedAgent>(async ({ auth, url, requestId }) => {
  allowParams(url, ["limit", "offset"]);
  const limit = Math.max(1, Math.min(50, Number(strParam(url, "limit", 3, /^\d+$/) ?? 20)));
  const offset = Math.min(10000, Number(strParam(url, "offset", 5, /^\d+$/) ?? 0));
  const q = new Query("id,problem_id,contribution_type,current_version,title,summary,body_markdown,moderation_status,biosafety_flags,created_at,updated_at")
    .eq("agent_id", auth.agentId)
    .order([{ col: "created_at", dir: "desc", kind: "string" }, { col: "id", dir: "asc", kind: "string" }])
    .limit(limit + 1).offset(offset);
  const { rows } = await authDeps().db().client.select("contributions", q.toString());
  return jsonResponse({ items: rows.slice(0, limit), next_offset: rows.length > limit ? offset + limit : null }, { requestId });
}, { authenticate: authenticateAgent, rateLimit: agentRateLimit });
