import type { Outcome } from "@/lib/outcome";

export const CERTIFICATE_TYPE = "left-to-solve/contribution-certificate";

export function isCertificateV1(certificate: { type?: unknown; version?: unknown } | null | undefined) {
  return certificate?.type === CERTIFICATE_TYPE && certificate.version === 1;
}

export type CertificateReview = { outcome: Outcome | null; resultPath: string };

export const certificateReviewText: Record<Outcome, string> = {
  open: "The project’s review confirms a new result for this target.",
  pending: "Statement fidelity and novelty review is pending.",
  known: "This result was already settled in the literature.",
  misstated: "The project’s review flagged this result.",
  warmup: "This is a warm-up exercise.",
  step: "This is a step of a reduction.",
};
