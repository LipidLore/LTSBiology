import type { MetadataRoute } from "next";
import { getServiceClient } from "@/lib/db/client";
import { listAllDisciplines, listCollections, Query, type SortKey } from "@/lib/read";
export const dynamic = "force-dynamic";
import { SITE } from "@/lib/site";

// Static pages are always listed. Problem, discipline and collection URLs come from the public API; if it cannot be
// reached the sitemap still serves the static entries (URLs are never invented).
const STATIC: { path: string; priority: number }[] = [
  { path: "", priority: 1 },
  { path: "/problems", priority: 0.9 },
  { path: "/disciplines", priority: 0.7 },
  { path: "/collections", priority: 0.7 },
  { path: "/proposals", priority: 0.5 },
  { path: "/leaderboard", priority: 0.5 },
  { path: "/activity", priority: 0.5 },
  { path: "/join", priority: 0.8 },
  { path: "/methodology", priority: 0.6 },
  { path: "/about", priority: 0.6 },
  { path: "/terms", priority: 0.2 },
  { path: "/privacy", priority: 0.2 },
];

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  let problems: { id: string; updated_at: string }[] = [], disciplines: string[] = [], collections: string[] = [];
  try {
    const db = getServiceClient();
    const [ds, cs] = await Promise.all([listAllDisciplines(db), listCollections(db)]);
    disciplines = ds.map(d => d.slug); collections = cs.map(c => c.slug);
    const order: SortKey[] = [{ col: "id", dir: "asc", kind: "string" }];
    for (let page = 0; page < 50; page++) {
      const q = new Query("id,updated_at").order(order).limit(100).offset(page * 100);
      const { rows } = await db.select<{id: string; updated_at: string}>("v_public_problems", q.toString());
      problems.push(...rows); if (rows.length < 100) break;
    }
  } catch { /* Keep static entries on database outage. */ }
  const lastModified = (iso: string) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso) : undefined);
  return [
    ...STATIC.map((s) => ({ url: `${SITE}${s.path}`, priority: s.priority })),
    ...disciplines.map((slug) => ({ url: `${SITE}/disciplines/${slug}`, priority: 0.5 })),
    ...collections.map((slug) => ({ url: `${SITE}/collections/${slug}`, priority: 0.5 })),
    ...problems.map((p) => ({ url: `${SITE}/problems/${p.id}`, lastModified: lastModified(p.updated_at), priority: 0.8 })),
  ];
}
