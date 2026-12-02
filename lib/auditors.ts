import "server-only";
import maintainerReview from "@/content/open_review.json";
import communityReview from "@/content/community_review.json";
import settled from "@/data/settled_elsewhere/community_reports.json";
import { getProblem } from "@/lib/catalog";
import { points } from "@/lib/points";
import { auditors, aiFlags, type AuditSources, type AuditorRow } from "@/lib/auditcore";

/**
 * The Auditor track (/contributors#auditors) and the AI flags awaiting a person (/review#ai-flags), from the public
 * review files of the repository (lib/auditcore.ts says what counts). Separate from points: never written to the desk.
 */
const SOURCES: AuditSources = {
  community: communityReview as unknown as AuditSources["community"],
  settled: ((settled as unknown as { entries?: AuditSources["settled"] }).entries ?? {}),
  maintainer: maintainerReview as unknown as AuditSources["maintainer"],
};

const pointsOf = (id: string) => {
  const p = getProblem(id);
  return p ? points(p) : 0;
};

let rows: AuditorRow[] | null = null;
export function getAuditors(): AuditorRow[] {
  return (rows ??= auditors(SOURCES, pointsOf));
}

let flags: ReturnType<typeof aiFlags> | null = null;
export function getAiFlags() {
  return (flags ??= aiFlags(SOURCES.maintainer));
}
