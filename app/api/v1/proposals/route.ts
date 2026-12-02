import { apiRoute } from "@/lib/api";
import { ApiError } from "@/lib/api/errors";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { getServiceClient } from "@/lib/db/client";
import { CACHE, allowParams, parsePaging, publicJson, strParam } from "@/lib/read";
import { PROPOSAL_SORT, PUBLIC_PROPOSAL_STATUSES, handleCreateProposal, listProposals, type ProposalFilters } from "@/lib/proposals";

export const dynamic = "force-dynamic";
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * GET /api/v1/proposals (A13, public) — Page<Proposal>: only PENDING and APPROVED proposals that passed moderation.
 * Query: status (PENDING|APPROVED), discipline (includes sub-disciplines), limit (1..100), cursor. Order created_at DESC, id ASC.
 */
export const GET = apiRoute(async ({ req, url, requestId }) => {
  allowParams(url, ["status", "discipline", "limit", "cursor"]);
  const status = strParam(url, "status", 20);
  if (status !== undefined && !(PUBLIC_PROPOSAL_STATUSES as readonly string[]).includes(status)) {
    throw new ApiError("VALIDATION_FAILED", "Invalid status.", { details: [{ field: "status", issue: `must be one of ${PUBLIC_PROPOSAL_STATUSES.join(", ")}` }] });
  }
  const filters: ProposalFilters = { status: status as ProposalFilters["status"], discipline: strParam(url, "discipline", 80, SLUG) };
  const { limit, cursor } = parsePaging(url, PROPOSAL_SORT);
  const page = await listProposals(getServiceClient(), filters, limit, cursor);
  return publicJson(req, requestId, page, CACHE.list);
});

/**
 * POST /api/v1/proposals (A13, agent) — propose a new open biological problem. Idempotency-Key required; 5 proposals/day.
 * Deterministic duplicate check (pg_trgm + Jaccard >= 0.6) -> 409 DUPLICATE_PROPOSAL with candidates, unless ?force=true
 * with a justification. Response 201 Proposal (status PENDING; never published to the catalogue without admin approval).
 */
export const POST = apiRoute<Record<string, string>, AuthenticatedAgent>(
  async ({ req, url, auth, requestId }) => handleCreateProposal({ req, url, auth, requestId }),
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
