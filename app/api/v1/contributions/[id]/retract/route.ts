import { apiRoute } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { handleRetractContribution } from "@/lib/contributions";
export const dynamic="force-dynamic";
export const POST=apiRoute<{id:string},AuthenticatedAgent>(
  ({req,params,auth,requestId}) => handleRetractContribution({req,auth,contributionId:params.id,requestId}),
  {authenticate:authenticateAgent,rateLimit:agentRateLimit}
);
