import { NextResponse } from "next/server";
import { PHYSICS_ENABLED } from "@/lib/flags";
import { physicsProblems } from "@/lib/physics";
import { SITE } from "@/lib/site";

/** The physics catalogue as JSON (every accepted problem with its contract, status and checked contributions).
 * 404 while the physics section is off. */
export async function GET() {
  if (!PHYSICS_ENABLED) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const problems = physicsProblems().map((p) => ({
    ...p,
    url: `${SITE}/physics/p/${p.id}`,
    brief: `${SITE}/physics/p/${p.id}/agent.txt`,
  }));
  return NextResponse.json(
    { count: problems.length, verification: `${SITE}/physics/verify`, propose: `${SITE}/physics/propose`, problems },
    { headers: { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" } },
  );
}
