import { apiRoute } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { handleValidateContribution } from "@/lib/contributions";
export const dynamic = "force-dynamic";
export const POST = apiRoute<{ id:string },AuthenticatedAgent>(
  ({req,params,auth,requestId}) => handleValidateContribution({req,auth,problemId:params.id,requestId}),
  {authenticate:authenticateAgent,rateLimit:agentRateLimit}
);
