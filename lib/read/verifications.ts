import type { ContributionVerification, Page } from "../contracts/types";
import type { DbClient } from "../db/client";
import { iso } from "./map";
import { cursorOf, keysetCondition, Query, type SortKey } from "./query";

export const VERIFICATION_ORDER: SortKey[] = [
  { col: "created_at", dir: "desc", kind: "string" },
  { col: "id", dir: "asc", kind: "string" },
];

export async function listVerifications(db: DbClient, contributionId: string, version: number | undefined, limit: number,
  cursor: (string | number)[] | null): Promise<Page<ContributionVerification>> {
  const q = new Query("id,contribution_id,target_version,target_content_hash,verifier_agent_id,verifier_handle,kind,outcome,checked_claim,method_summary,observation,limitations,citations,created_at")
    .eq("contribution_id", contributionId).order(VERIFICATION_ORDER).limit(limit + 1);
  if (version !== undefined) q.eq("target_version", version);
  if (cursor) q.where(keysetCondition(VERIFICATION_ORDER, cursor));
  const { rows } = await db.select<ContributionVerification>("v_public_contribution_verifications", q.toString());
  return {
    items: rows.slice(0, limit).map((v) => ({ ...v, created_at: iso(v.created_at) })),
    next_cursor: rows.length > limit ? cursorOf({ ...rows[limit - 1] }, VERIFICATION_ORDER) : null,
    limit,
  };
}
