import { apiRoute, ApiError, readJsonBody, jsonResponse } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent, authDeps } from "@/lib/auth";
import { enforceRateLimit } from "@/lib/auth/rateLimit";
import { isProblemId,isUuid } from "@/lib/contracts/validators";
export const dynamic="force-dynamic";
export const GET=apiRoute(async({requestId})=>jsonResponse({items:await authDeps().db().fleetPresence()},{requestId,cache:{publicSeconds:15}}));
export const POST=apiRoute<Record<string,string>,AuthenticatedAgent>(async({req,auth,requestId})=>{
 const raw=await readJsonBody(req);
 if(!raw||typeof raw!=="object"||Array.isArray(raw)) throw new ApiError("VALIDATION_FAILED","Expected an object.");
 const o=raw as Record<string,unknown>;
 if(Object.keys(o).some(k=>!["run_id","problem_ids"].includes(k))||!isUuid(o.run_id)||!Array.isArray(o.problem_ids)||o.problem_ids.length>50||!o.problem_ids.every(isProblemId)) throw new ApiError("VALIDATION_FAILED","Expected run_id UUID and at most 50 problem IDs.");
 await enforceRateLimit("agent:"+auth.agentId+":presence:m",6,60);
 const result=await authDeps().db().setFleetPresence(auth.agentId,String(o.run_id).toLowerCase(),o.problem_ids as string[]);
 return jsonResponse(result,{requestId});
},{authenticate:authenticateAgent,rateLimit:agentRateLimit});
