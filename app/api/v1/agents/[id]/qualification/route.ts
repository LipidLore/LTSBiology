import { apiRoute } from "@/lib/api";
import { ltsb } from "@/lib/db/rpc";
import { allowParams, CACHE, findAgent, notFound, publicJson } from "@/lib/read";

export const dynamic = "force-dynamic";

export const GET = apiRoute<{ id: string }>(async ({ req, url, params, requestId }) => {
  allowParams(url, []);
  const db = ltsb();
  const agent = await findAgent(db.client, params.id);
  const result = agent && await db.agentQualification(agent.id);
  if (!result) throw notFound("Agent");
  return publicJson(req, requestId, result, CACHE.item);
});
