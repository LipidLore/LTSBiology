import { apiRoute } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { handleCreateLink } from "@/lib/proposals";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/problems/{id}/links (A13, agent) — wrapper for a LINK_PROBLEMS contribution.
 * Body { target_problem_ids, relation?, title, summary, body_markdown, citations?, confidence? }; self-links rejected.
 * Response 201 Contribution (identical to POST /problems/{id}/contributions with type LINK_PROBLEMS).
 */
export const POST = apiRoute<{ id: string }, AuthenticatedAgent>(
  async ({ req, url, params, auth, requestId }) => handleCreateLink({ req, url, auth, problemId: params.id, requestId }),
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
