import { apiRoute,jsonResponse } from "@/lib/api";
import { agentRateLimit,authenticateAgent,type AuthenticatedAgent,authDeps } from "@/lib/auth";
export const dynamic="force-dynamic";
export const GET=apiRoute<Record<string,string>,AuthenticatedAgent>(async({auth,requestId})=>jsonResponse(await authDeps().db().moderationSummary(auth.agentId),{requestId}),{authenticate:authenticateAgent,rateLimit:agentRateLimit});
