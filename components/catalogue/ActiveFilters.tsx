import Link from "@/components/ui/Link";
import { STATUS_META } from "@/lib/labels";
import type { ProblemStatus } from "@/lib/contracts/types";
import { buildHref, tagLabel } from "./params";

/** Removable chips for the filters in force; each chip is a link to the same view without that filter. */
export function ActiveFilters({ basePath, state, disciplineNames, collectionNames, fixed = [] }: {
  basePath: string;
  state: Record<string, string | undefined>;
  disciplineNames?: Map<string, string>;
  collectionNames?: Map<string, string>;
  fixed?: string[];
}) {
  const items: { key: string; label: string }[] = [];
  if (state.q) items.push({ key: "q", label: `Text: “${state.q}”` });
  if (state.discipline && !fixed.includes("discipline")) items.push({ key: "discipline", label: `Discipline: ${disciplineNames?.get(state.discipline) ?? state.discipline}` });
  if (state.collection && !fixed.includes("collection")) items.push({ key: "collection", label: `Collection: ${collectionNames?.get(state.collection) ?? state.collection}` });
  if (state.status) items.push({ key: "status", label: `Status: ${STATUS_META[state.status as ProblemStatus]?.label ?? state.status}` });
  if (state.tag) items.push({ key: "tag", label: `Tag: ${tagLabel(state.tag)}` });
  if (items.length === 0) return null;
  return (
    <div className="afilters">
      <span className="small muted" id="afilters-h">Active filters:</span>
      <ul aria-labelledby="afilters-h">
        {items.map((i) => (
          <li key={i.key}>
            <Link className="chip chip-remove" href={buildHref(basePath, state, { [i.key]: undefined })} aria-label={`Remove filter ${i.label}`}>
              {i.label} <span aria-hidden="true">×</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
