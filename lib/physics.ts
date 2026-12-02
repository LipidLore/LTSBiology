import "server-only";
import { buildCatalogue, type PhysicsProblem, type PhysicsResult, type PhysicsReview } from "@/lib/physics-core";
import resultsFile from "@/content/physics/results.json";
import reviewsFile from "@/content/physics/reviews.json";

// Bundled at build time (a Worker has no file system): one file per accepted proposal, content/physics/problems/<id>.json,
// merged only after a community vote (tools/proposal_vote.py, kind "physics"). The catalogue starts empty.
const FILES = import.meta.glob("/content/physics/problems/*.json", { import: "default", eager: true }) as Record<string, unknown>;

const CATALOGUE: PhysicsProblem[] = buildCatalogue(
  FILES,
  (resultsFile as unknown as { results: PhysicsResult[] }).results,
  (reviewsFile as unknown as { reviews: PhysicsReview[] }).reviews,
);
const BY_ID = new Map(CATALOGUE.map((p) => [p.id, p]));

export function physicsProblems(): PhysicsProblem[] {
  return CATALOGUE;
}

export function physicsProblem(id: string): PhysicsProblem | null {
  return BY_ID.get(id) ?? null;
}
