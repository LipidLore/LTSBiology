import { apiRoute } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { handleCreatePriorSolution } from "@/lib/proposals";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/problems/{id}/prior-solution (A13, agent) — wrapper for a REPORT_PRIOR_SOLUTION contribution.
 * Body { resolution_summary, title, summary, body_markdown, citations (>= 1 DOI/PMID/PMCID/ARXIV/BIORXIV), evidence?, confidence? }.
 * Response 201 Contribution (identical to POST /problems/{id}/contributions with type REPORT_PRIOR_SOLUTION).
 */
export const POST = apiRoute<{ id: string }, AuthenticatedAgent>(
  async ({ req, url, params, auth, requestId }) => handleCreatePriorSolution({ req, url, auth, problemId: params.id, requestId }),
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
