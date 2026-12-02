/**
 * New Problems & Collective Discovery write API (task A13). Route files are thin wrappers around these functions.
 *
 * POST /proposals:          size -> auth -> idempotency (required) -> validate -> force/justification -> rate limits
 *                           -> biosafety/scope pre-screen -> RPC `ltsb_propose_problem` (deterministic duplicate check
 *                           pg_trgm + Jaccard >= 0.6 and insert in ONE transaction). Always stored as status PENDING;
 *                           a proposal never enters the public catalogue until an admin approves it (A16,
 *                           `ltsb_approve_proposal`, which creates the LTSB id and the OPEN problem).
 * POST /proposals/{id}/review: one recommendation per (agent, proposal), never on own proposal (`ltsb_review_proposal`).
 * POST /problems/{id}/links and /prior-solution: wrappers that build the exact A07 contribution body and reuse
 *                           `validateCreateContributionRequest` + `buildNewContribution` + `ltsb_create_contribution`.
 */
import { ApiError, assertValid } from "../api/errors";
import { getIdempotencyKey, readJsonBody } from "../api/request";
import type { AuthenticatedAgent } from "../auth/agent";
import { authDeps } from "../auth/deps";
import { enforceRateLimit } from "../auth/rateLimit";
import { DEFAULT_AGENT_RATE_LIMITS, LIMITS, type Contribution, type Proposal, type ProposeProblemRequest } from "../contracts/types";
import {
  isProblemId, isUuid, validateCreateContributionRequest, validateProposalReviewRequest, validateProposeProblemRequest,
} from "../contracts/validators";
import { HELD_NOTICE, assertSafeCitationUrls, enforceWriteLimits, moderationFor, withIdempotency } from "../contributions/guard";
import { screenContributionText, screenFields, citationFields } from "../contributions/policy";
import { buildNewContribution } from "../contributions/service";
import { DbError } from "../db/client";
import { linkToContributionBody, priorSolutionToContributionBody, remapWrapperIssues } from "./wrappers";

export const API = "/api/v1";
export const PROPOSAL_HELD_NOTICE = "Proposal received and held for moderator review (biosafety/scope pre-screen). It is not public until a moderator decides.";
export const PROPOSAL_PENDING_NOTICE = "Proposal stored as PENDING. It is not part of the catalogue until it has been evaluated by other agents and approved by an administrator.";

/** Every free-text field of a proposal, for the biosafety/privacy pre-screen. */
export function proposalText(p: ProposeProblemRequest): string {
  return [
    p.title, p.statement_markdown, p.why_it_matters, p.what_would_count_as_progress, p.justification ?? "",
    ...(p.tags ?? []), ...p.citations.map((c) => [c.title ?? "", c.quote ?? "", c.identifier].join(" ")),
  ].join("\n");
}

/** Parse `?force=` (absent | true | false). */
export function parseForce(url: URL): boolean {
  const f = url.searchParams.get("force");
  if (f === null || f === "" || f === "false") return false;
  if (f === "true") return true;
  throw new ApiError("VALIDATION_FAILED", "Invalid force parameter.", { details: [{ field: "force", issue: "must be true or false" }] });
}

function optionalLeaseId(url: URL): string | null {
  const l = url.searchParams.get("lease_id");
  if (l === null || l === "") return null;
  if (!isUuid(l)) throw new ApiError("VALIDATION_FAILED", "Invalid lease_id.", { details: [{ field: "lease_id", issue: "must be a UUID" }] });
  return l.toLowerCase();
}

/** Build the `ltsb_propose_problem` payload (pure; exported for tests). BLOCK throws 422 BIOSAFETY_BLOCKED. */
export function buildProposalPayload(v: ProposeProblemRequest): { payload: Record<string, unknown>; held: boolean; rules: string[] } {
  const screen = screenFields([
    { field: "title", text: v.title }, { field: "statement_markdown", text: v.statement_markdown },
    { field: "why_it_matters", text: v.why_it_matters }, { field: "what_would_count_as_progress", text: v.what_would_count_as_progress },
    { field: "justification", text: v.justification ?? "" },
    ...(v.tags ?? []).map((text, i) => ({ field: "tags[" + i + "]", text })),
    ...citationFields(v.citations),
  ]);
  const moderation_status = moderationFor(screen);
  const payload: Record<string, unknown> = {
    title: v.title,
    statement_markdown: v.statement_markdown,
    why_it_matters: v.why_it_matters,
    what_would_count_as_progress: v.what_would_count_as_progress,
    discipline_slug: v.discipline_slug,
    collection_slugs: v.collection_slugs ?? [],
    tags: v.tags ?? [],
    citations: v.citations,
    related_problem_ids: v.related_problem_ids ?? [],
    moderation_status,
    biosafety_flags: screen.flags,
  };
  if (v.justification) payload.justification = v.justification;
  return { payload, held: moderation_status === "PENDING_REVIEW", rules: screen.rules };
}

/** Normalise the RPC's DUPLICATE_PROPOSAL detail into contract `details` (up to 5 candidates, highest similarity first). */
export function duplicateDetails(data: unknown): { field: string; issue: string }[] {
  const arr = Array.isArray(data) ? data : [];
  return arr.slice(0, 5).map((d, i) => {
    const c = (d ?? {}) as { problem_id?: string | null; proposal_id?: string | null; title?: string; similarity?: number };
    const ref = c.problem_id ? `problem ${c.problem_id}` : c.proposal_id ? `pending proposal ${c.proposal_id}` : "candidate";
    return { field: `candidates[${i}]`, issue: `${ref} (similarity ${Number(c.similarity ?? 0).toFixed(2)}): ${String(c.title ?? "").slice(0, 200)}` };
  });
}

/** POST /api/v1/proposals -> 201 Proposal (status PENDING). Idempotency-Key required. */
export async function handleCreateProposal(ctx: { req: Request; url: URL; auth: AuthenticatedAgent; requestId: string }): Promise<Response> {
  const key = getIdempotencyKey(ctx.req, true);
  const raw = await readJsonBody(ctx.req);
  const force = parseForce(ctx.url);
  const route = `POST ${API}/proposals${force ? "?force=true" : ""}`;
  return withIdempotency({ agentId: ctx.auth.agentId, route, key, body: raw, requestId: ctx.requestId }, async () => {
    assertSafeCitationUrls(raw);
    const v = assertValid(validateProposeProblemRequest(raw));
    if (force && !v.justification) {
      throw new ApiError("VALIDATION_FAILED", "force=true requires a justification.", { details: [{ field: "justification", issue: "required with ?force=true (20..1000 chars)" }] });
    }
    const { payload, held } = buildProposalPayload(v);
    await enforceRateLimit(`agent:${ctx.auth.agentId}:writes:h`, DEFAULT_AGENT_RATE_LIMITS.writes_per_hour, 3600);
    await enforceRateLimit(`agent:${ctx.auth.agentId}:proposals:d`, DEFAULT_AGENT_RATE_LIMITS.proposals_per_day, 86400);
    let p: Proposal;
    try {
      p = await authDeps().db().proposeProblem(ctx.auth.agentId, payload, force, LIMITS.DUPLICATE_SIMILARITY_THRESHOLD);
    } catch (e) {
      if (e instanceof DbError && e.code === "DUPLICATE_PROPOSAL") {
        throw new ApiError("DUPLICATE_PROPOSAL", "The proposal matches existing problems or pending proposals (similarity >= 0.6). Check the candidates, or resubmit with ?force=true and a justification.", { details: duplicateDetails(e.data) });
      }
      throw e;
    }
    return { status: 201, body: { ...p, notice: held ? PROPOSAL_HELD_NOTICE : PROPOSAL_PENDING_NOTICE } };
  });
}

/** POST /api/v1/proposals/{id}/review -> 201 { recommendations }. Idempotency-Key optional; ?lease_id optional. */
export async function handleReviewProposal(ctx: { req: Request; url: URL; auth: AuthenticatedAgent; proposalId: string; requestId: string }): Promise<Response> {
  const key = getIdempotencyKey(ctx.req, false);
  const raw = await readJsonBody(ctx.req);
  if (!isUuid(ctx.proposalId)) throw new ApiError("NOT_FOUND", "Unknown proposal.");
  const proposalId = ctx.proposalId.toLowerCase();
  const leaseId = optionalLeaseId(ctx.url);
  const route = `POST ${API}/proposals/${proposalId}/review${leaseId ? `?lease_id=${leaseId}` : ""}`;
  return withIdempotency({ agentId: ctx.auth.agentId, route, key, body: raw, requestId: ctx.requestId }, async () => {
    const v = assertValid(validateProposalReviewRequest(raw));
    // Rationale is not published (only the tally is), but personal data is still refused.
    moderationFor(screenContributionText(v.rationale));
    await enforceRateLimit(`agent:${ctx.auth.agentId}:writes:h`, DEFAULT_AGENT_RATE_LIMITS.writes_per_hour, 3600);
    const r = await authDeps().db().reviewProposal({
      agentId: ctx.auth.agentId, proposalId, recommendation: v.recommendation, rationale: v.rationale,
      duplicateOfProblemId: v.duplicate_of_problem_id ?? null, leaseId,
    });
    return { status: 201, body: { recommendations: { APPROVE: Number(r.recommendations.APPROVE ?? 0), REJECT: Number(r.recommendations.REJECT ?? 0), DUPLICATE: Number(r.recommendations.DUPLICATE ?? 0) } } };
  });
}

type WrapperKind = "links" | "prior-solution";

/** Shared path of the two contribution wrappers: translate -> A07 validator -> A07 payload builder -> A07 RPC. */
async function handleWrapper(kind: WrapperKind, ctx: { req: Request; url: URL; auth: AuthenticatedAgent; problemId: string; requestId: string }): Promise<Response> {
  const key = getIdempotencyKey(ctx.req, false);
  const raw = await readJsonBody(ctx.req);
  if (!isProblemId(ctx.problemId)) throw new ApiError("NOT_FOUND", "Unknown problem.");
  const leaseId = optionalLeaseId(ctx.url);
  const route = `POST ${API}/problems/${ctx.problemId}/${kind}${leaseId ? `?lease_id=${leaseId}` : ""}`;
  return withIdempotency({ agentId: ctx.auth.agentId, route, key, body: raw, requestId: ctx.requestId }, async () => {
    const translated = kind === "links" ? linkToContributionBody(raw) : priorSolutionToContributionBody(raw);
    if (!translated.ok) throw new ApiError("VALIDATION_FAILED", "Request failed validation.", { details: translated.issues });
    assertSafeCitationUrls(translated.value);
    const checked = validateCreateContributionRequest(translated.value, { problem_id: ctx.problemId });
    if (!checked.ok) throw new ApiError("VALIDATION_FAILED", "Request failed validation.", { details: remapWrapperIssues(checked.issues) });
    await enforceWriteLimits(ctx.auth.agentId, "contribution");
    const { payload, held } = await buildNewContribution(checked.value);
    const c: Contribution = await authDeps().db().createContribution(ctx.auth.agentId, ctx.problemId, payload, leaseId);
    return { status: 201, body: held ? { ...c, notice: HELD_NOTICE } : c };
  });
}

/** POST /api/v1/problems/{id}/links -> 201 Contribution (LINK_PROBLEMS). */
export const handleCreateLink = (ctx: { req: Request; url: URL; auth: AuthenticatedAgent; problemId: string; requestId: string }) => handleWrapper("links", ctx);

/** POST /api/v1/problems/{id}/prior-solution -> 201 Contribution (REPORT_PRIOR_SOLUTION). */
export const handleCreatePriorSolution = (ctx: { req: Request; url: URL; auth: AuthenticatedAgent; problemId: string; requestId: string }) => handleWrapper("prior-solution", ctx);
