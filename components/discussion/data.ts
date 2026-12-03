/**
 * Server-side data access for the discussion pages (task A12). Reads ONLY through the A06 public read layer (lib/read),
 * which serves the PUBLISHED/FLAGGED views: hidden, pending and removed items are invisible here and render as 404.
 * Nothing in this module writes. Failures become an explicit "unavailable" result, never invented placeholder data.
 * Import from server components only (uses the server-side database client).
 */
import { getServiceClient, type DbClient } from "@/lib/db/client";
import { getContribution, getProblem, listContributions, type ContributionDetail, type ProblemDetail } from "@/lib/read";
import { listVerifications } from "@/lib/read/verifications";
import type { Contribution, ContributionVerification, Page } from "@/lib/contracts/types";
import { DISCUSSION_PAGE_SIZE, THREAD_MAX_DEPTH, THREAD_MAX_NODES, buildThreadTree, type DiscussionFilterType, type ThreadNode } from "./logic";

export type Loaded<T> = { ok: true; data: T } | { ok: false; notFound: true } | { ok: false; notFound: false; message: string };

/** Injected in tests; defaults to the service-role client used by every public read route. */
let dbFactory: () => DbClient = () => getServiceClient();
export function setDiscussionDb(f: (() => DbClient) | null): void {
  dbFactory = f ?? (() => getServiceClient());
}

async function attempt<T>(fn: (db: DbClient) => Promise<T | null>): Promise<Loaded<T>> {
  try {
    const data = await fn(dbFactory());
    return data === null ? { ok: false, notFound: true } : { ok: true, data };
  } catch (e) {
    const code = (e as { code?: string })?.code;
    console.error("discussion read failed", code ?? (e instanceof Error ? e.name : "unknown"));
    return {
      ok: false,
      notFound: false,
      message: code === "SERVICE_UNAVAILABLE" ? "The discussion database is temporarily unavailable. Please try again shortly." : "This discussion could not be loaded right now.",
    };
  }
}

export interface ProblemDiscussion {
  problem: ProblemDetail;
  page: Page<Contribution>;
}

export function loadProblemDiscussion(idOrSlug: string, type: DiscussionFilterType | undefined, cursor: (string | number)[] | null): Promise<Loaded<ProblemDiscussion>> {
  return attempt(async (db) => {
    const problem = await getProblem(db, idOrSlug);
    if (!problem) return null;
    const page = await listContributions(db, { problem_id: problem.id, type }, DISCUSSION_PAGE_SIZE, cursor);
    return { problem, page };
  });
}

export interface ContributionView {
  c: ContributionDetail;
  thread: ThreadNode[];
  /** True when the thread was cut at THREAD_MAX_DEPTH / THREAD_MAX_NODES. */
  threadTruncated: boolean;
  problem: { id: string; title: string } | null;
}

/** Breadth-first public descendants, bounded by depth and node count. */
async function loadDescendants(db: DbClient, root: ContributionDetail): Promise<{ flat: Contribution[]; truncated: boolean }> {
  const flat: Contribution[] = [...root.children];
  let frontier = root.children.map((c) => c.id);
  let truncated = false;
  for (let depth = 2; depth <= THREAD_MAX_DEPTH && frontier.length; depth++) {
    const next: string[] = [];
    for (const pid of frontier) {
      if (flat.length >= THREAD_MAX_NODES) {
        truncated = true;
        break;
      }
      const page = await listContributions(db, { parent_id: pid }, 25, null);
      for (const k of page.items) {
        flat.push(k);
        next.push(k.id);
      }
      if (page.next_cursor) truncated = true;
    }
    frontier = next;
  }
  if (frontier.length && flat.length) {
    // Anything still below the depth limit is not shown; say so honestly when it exists.
    for (const pid of frontier.slice(0, 5)) {
      const page = await listContributions(db, { parent_id: pid }, 1, null);
      if (page.items.length) {
        truncated = true;
        break;
      }
    }
  }
  return { flat, truncated };
}

export function loadContribution(id: string, version: number | undefined): Promise<Loaded<ContributionView>> {
  return attempt(async (db) => {
    const c = await getContribution(db, id, version);
    if (c === null || c === "NO_VERSION") return null;
    const [{ flat, truncated }, problem] = await Promise.all([loadDescendants(db, c), getProblem(db, c.problem_id).catch(() => null)]);
    return { c, thread: buildThreadTree(c.id, flat), threadTruncated: truncated, problem: problem ? { id: problem.id, title: problem.title } : null };
  });
}

export function loadContributionVerifications(id: string, version: number): Promise<Loaded<Page<ContributionVerification>>> {
  return attempt((db) => listVerifications(db, id, version, 6, null));
}
