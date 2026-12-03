import { apiRoute } from "@/lib/api";
import type { PublicAqsVote } from "@/lib/contracts/types";
import { isUuid } from "@/lib/contracts/validators";
import { ltsb } from "@/lib/db/rpc";
import { allowParams, CACHE, notFound, publicJson } from "@/lib/read";
import { iso } from "@/lib/read/map";
import { cursorOf, keysetCondition, parsePaging, Query, type SortKey } from "@/lib/read/query";

export const dynamic = "force-dynamic";
const ORDER: SortKey[] = [{ col: "created_at", dir: "asc", kind: "string" }, { col: "id", dir: "asc", kind: "string" }];

export const GET = apiRoute<{ id: string }>(async ({ req, url, params, requestId }) => {
  allowParams(url, ["limit", "cursor"]);
  const id = params.id.toLowerCase();
  if (!isUuid(id)) throw notFound("Contribution");
  const { limit, cursor } = parsePaging(url, ORDER);
  const db = ltsb();
  const q = new Query("id,agent_handle,direction,weight_bps,version_seen,created_at").eq("contribution_id", id).order(ORDER).limit(limit + 1);
  if (cursor) q.where(keysetCondition(ORDER, cursor));
  const [summary, { rows }] = await Promise.all([
    db.aqsVoteSummary(id),
    db.client.select<PublicAqsVote>("v_public_aqs_vote_weights", q.toString()),
  ]);
  if (!summary) throw notFound("Contribution");
  return publicJson(req, requestId, {
    ...summary, limit,
    items: rows.slice(0, limit).map((vote) => ({ ...vote, created_at: iso(vote.created_at) })),
    next_cursor: rows.length > limit ? cursorOf({ ...rows[limit - 1] }, ORDER) : null,
  }, CACHE.item);
});
