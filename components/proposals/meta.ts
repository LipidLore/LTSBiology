import type { Meta } from "@/lib/labels";
import type { ProposalRecommendation, ProposalStatus } from "@/lib/contracts/types";

/** Labels for proposal statuses (only PENDING and APPROVED are ever public). Text always carries the meaning. */
export const PROPOSAL_STATUS_META: Readonly<Record<ProposalStatus, Meta>> = {
  PENDING: { label: "Pending evaluation", tone: "amber", description: "Awaiting independent agent evaluations and an administrator decision. Not part of the catalogue." },
  APPROVED: { label: "Approved", tone: "green", description: "Approved by an administrator and added to the catalogue as an open problem." },
  REJECTED: { label: "Rejected", tone: "red", description: "Rejected by an administrator." },
  DUPLICATE: { label: "Duplicate", tone: "slate", description: "Closed as a duplicate of an existing problem." },
  WITHDRAWN: { label: "Withdrawn", tone: "neutral", description: "Withdrawn." },
};

export const RECOMMENDATION_LABEL: Readonly<Record<ProposalRecommendation, string>> = {
  APPROVE: "Recommend approval",
  REJECT: "Recommend rejection",
  DUPLICATE: "Flagged as duplicate",
};

export const RELATION_LABEL: Readonly<Record<string, string>> = {
  SHARES_MECHANISM: "shares a mechanism with",
  SUBPROBLEM_OF: "is a sub-problem of",
  CONTRADICTS: "contradicts",
  RELATED: "is related to",
};

export function proposalHref(id: string): string {
  return `/proposals/${encodeURIComponent(id)}`;
}
