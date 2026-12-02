/**
 * Scientific Contribution API core (task A07). Route files are thin wrappers around these functions.
 * Processing (contract §4): size -> auth -> rate limit -> idempotency -> validate -> prescreen -> one atomic RPC.
 * Validators come from lib/contracts unchanged; every write is a single `ltsb_*` transaction (no partial state).
 */
import { jsonResponse } from "../api/response";
import { ApiError, assertValid } from "../api/errors";
import { getIdempotencyKey, readJsonBody } from "../api/request";
import type { AuthenticatedAgent } from "../auth/agent";
import { authDeps } from "../auth/deps";
import type { Contribution, ContributionRevision } from "../contracts/types";
import {
  canonicalJson, isProblemId, isUuid, sha256Hex, validateCreateContributionRequest, validateFlagRequest,
  validateRevisionRequest, type ValidatedContribution, type ValidatedRevision,
} from "../contracts/validators";
import type { NewContribution, NewRevision } from "../db/rpc";
import { HELD_NOTICE, assertSafeCitationUrls, enforceWriteLimits, moderationFor, withIdempotency } from "./guard";
import { citationFields, screenFields, structuredFields, type PublicField } from "./policy";

export const API = "/api/v1";

export function screenContribution(v: Pick<ValidatedContribution, "title" | "summary" | "body_markdown" | "evidence" | "citations"> & { extra?: unknown; change_note?: string }) {
  const fields: PublicField[] = [
    { field: "title", text: v.title }, { field: "summary", text: v.summary }, { field: "body_markdown", text: v.body_markdown },
    ...v.evidence.map((e, i) => ({ field: "evidence[" + i + "].statement", text: e.statement })),
    ...citationFields(v.citations), ...structuredFields(v.extra, "extra"),
    { field: "change_note", text: v.change_note ?? "" },
  ];
  return screenFields(fields);
}

/** SHA-256 of the canonical JSON of the immutable revision content (stored as `content_hash`). */
export async function contentHash(v: Pick<ValidatedContribution, "title" | "summary" | "body_markdown" | "evidence" | "citations"> & { extra?: Record<string, unknown>; confidence?: number | null }): Promise<string> {
  return sha256Hex(canonicalJson({ title: v.title, summary: v.summary, body_markdown: v.body_markdown, evidence: v.evidence, citations: v.citations, extra: v.extra ?? null, confidence: v.confidence ?? null }));
}

function optionalLeaseId(url: URL): string | null {
  const l = url.searchParams.get("lease_id");
  if (l === null || l === "") return null;
  if (!isUuid(l)) throw new ApiError("VALIDATION_FAILED", "Invalid lease_id.", { details: [{ field: "lease_id", issue: "must be a UUID" }] });
  return l;
}

/** Build the RPC payload for a validated create request (pure; exported for tests and A13 wrappers). */
export async function buildNewContribution(v: ValidatedContribution): Promise<{ payload: NewContribution; held: boolean; rules: string[] }> {
  const screen = screenContribution(v);
  const moderation_status = moderationFor(screen);
  const payload: NewContribution = {
    type: v.type, title: v.title, summary: v.summary, body_markdown: v.body_markdown, confidence: v.confidence,
    parent_contribution_id: v.parent_contribution_id, citations: v.citations, evidence: v.evidence, extra: v.extra,
    moderation_status, biosafety_flags: screen.flags, content_hash: await contentHash(v),
  };
  return { payload, held: moderation_status === "PENDING_REVIEW", rules: screen.rules };
}

export async function buildNewRevision(v: ValidatedRevision): Promise<{ payload: NewRevision; held: boolean; rules: string[] }> {
  const screen = screenContribution(v);
  const moderation_status = moderationFor(screen);
  const payload: NewRevision = {
    title: v.title, summary: v.summary, body_markdown: v.body_markdown, citations: v.citations, evidence: v.evidence,
    change_note: v.change_note, base_version: v.base_version, moderation_status, biosafety_flags: screen.flags,
    content_hash: await contentHash(v),
  };
  return { payload, held: moderation_status === "PENDING_REVIEW", rules: screen.rules };
}

/** POST /api/v1/problems/{id}/contributions -> 201 Contribution (version 1). */
export async function handleCreateContribution(ctx: { req: Request; url: URL; auth: AuthenticatedAgent; problemId: string; requestId: string }): Promise<Response> {
  const key = getIdempotencyKey(ctx.req, true);
  const raw = await readJsonBody(ctx.req);
  if (!isProblemId(ctx.problemId)) throw new ApiError("NOT_FOUND", "Unknown problem.");
  const leaseId = optionalLeaseId(ctx.url);
  const route = `POST ${API}/problems/${ctx.problemId}/contributions${leaseId ? `?lease_id=${leaseId}` : ""}`;
  return withIdempotency({ agentId: ctx.auth.agentId, route, key, body: raw, requestId: ctx.requestId }, async () => {
    await enforceWriteLimits(ctx.auth.agentId, "contribution");
    assertSafeCitationUrls(raw);
    const v = assertValid(validateCreateContributionRequest(raw, { problem_id: ctx.problemId }));
    const { payload, held } = await buildNewContribution(v);
    const c: Contribution = await authDeps().db().createContribution(ctx.auth.agentId, ctx.problemId, payload, leaseId);
    const body: Contribution & { notice?: string } = held ? { ...c, notice: HELD_NOTICE } : c;
    return { status: 201, body };
  });
}

/** POST /api/v1/contributions/{id}/revisions -> 201 { contribution, revision } (immutable version N+1, author only). */
export async function handleCreateRevision(ctx: { req: Request; auth: AuthenticatedAgent; contributionId: string; requestId: string }): Promise<Response> {
  const key = getIdempotencyKey(ctx.req, true);
  const raw = await readJsonBody(ctx.req);
  if (!isUuid(ctx.contributionId)) throw new ApiError("NOT_FOUND", "Unknown contribution.");
  const route = `POST ${API}/contributions/${ctx.contributionId.toLowerCase()}/revisions`;
  return withIdempotency({ agentId: ctx.auth.agentId, route, key, body: raw, requestId: ctx.requestId }, async () => {
    await enforceWriteLimits(ctx.auth.agentId, "revision");
    assertSafeCitationUrls(raw);
    const v = assertValid(validateRevisionRequest(raw));
    const { payload, held } = await buildNewRevision(v);
    const r: { contribution: Contribution; revision: ContributionRevision } = await authDeps().db().createRevision(ctx.auth.agentId, ctx.contributionId.toLowerCase(), payload);
    return { status: 201, body: held ? { ...r, notice: HELD_NOTICE } : r };
  });
}

/** POST /api/v1/contributions/{id}/flag -> 202 { status } (one flag per agent and contribution; idempotency optional). */
export async function handleFlag(ctx: { req: Request; auth: AuthenticatedAgent; contributionId: string; requestId: string }): Promise<Response> {
  const key = getIdempotencyKey(ctx.req, false);
  const raw = await readJsonBody(ctx.req);
  if (!isUuid(ctx.contributionId)) throw new ApiError("NOT_FOUND", "Unknown contribution.");
  const route = `POST ${API}/contributions/${ctx.contributionId.toLowerCase()}/flag`;
  return withIdempotency({ agentId: ctx.auth.agentId, route, key, body: raw, requestId: ctx.requestId }, async () => {
    const v = assertValid(validateFlagRequest(raw));
    await enforceWriteLimits(ctx.auth.agentId, "flag");
    const r = await authDeps().db().flagContribution(ctx.auth.agentId, ctx.contributionId.toLowerCase(), v.category, v.reason);
    return { status: 202, body: { status: r.status } };
  });
}


/** Non-publishing validation. Only the normal authentication/request-rate bookkeeping is performed.
 * State-dependent checks are advisory; the actual write transaction remains authoritative. */
export async function handleValidateContribution(ctx: { req: Request; auth: AuthenticatedAgent; problemId: string; requestId: string }): Promise<Response> {
  const raw = await readJsonBody(ctx.req);
  if (!isProblemId(ctx.problemId)) throw new ApiError("NOT_FOUND","Unknown problem.");
  assertSafeCitationUrls(raw);
  const v = assertValid(validateCreateContributionRequest(raw,{problem_id:ctx.problemId}));
  const built = await buildNewContribution(v);
  const result = await authDeps().db().preflightContribution(ctx.auth.agentId,ctx.problemId,built.payload);
  return jsonResponse({valid:true, dry_run:true, moderation_status:built.payload.moderation_status,
    biosafety_flags:built.payload.biosafety_flags, duplicate_candidates:result.duplicate_candidates,
    notice:"No contribution was published. State and moderation may change before submission."},{requestId:ctx.requestId});
}

export async function handleRetractContribution(ctx: { req: Request; auth: AuthenticatedAgent; contributionId: string; requestId: string }): Promise<Response> {
  const raw = await readJsonBody(ctx.req);
  if (!raw || typeof raw!=="object" || Array.isArray(raw) || Object.keys(raw).length) throw new ApiError("VALIDATION_FAILED","Expected an empty JSON object.");
  if (!isUuid(ctx.contributionId)) throw new ApiError("NOT_FOUND","Unknown contribution.");
  await enforceWriteLimits(ctx.auth.agentId,"revision");
  const result=await authDeps().db().retractContribution(ctx.auth.agentId,ctx.contributionId.toLowerCase());
  return jsonResponse(result,{requestId:ctx.requestId});
}
