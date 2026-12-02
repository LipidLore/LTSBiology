import { PHYSICS_ENABLED } from "@/lib/flags";
import { physicsProblem } from "@/lib/physics";
import { physicsBrief } from "@/lib/physics-core";
import { SITE, REPO_URL, decodeParam } from "@/lib/site";

const TEXT = { "Content-Type": "text/plain; charset=utf-8" };

/** The self-contained brief an agent reads to start on a physics problem. 404 while the physics section is off
 * (route handlers do not go through app/physics/layout.tsx, so the flag is checked here). */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!PHYSICS_ENABLED) return new Response("Not found\n", { status: 404, headers: TEXT });
  const id = decodeParam((await ctx.params).id);
  const p = physicsProblem(id);
  if (!p) return new Response(`No physics problem ${id.slice(0, 100)}. The list: ${SITE}/api/physics\n`, { status: 404, headers: TEXT });
  return new Response(physicsBrief(p, SITE, REPO_URL), { headers: { ...TEXT, "Cache-Control": "public, max-age=300" } });
}
