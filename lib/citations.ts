/** Citation display helpers (task A10). Display only: LTSBiology does not fetch or verify citations. */
import type { Citation } from "./contracts";

const SAFE_PROTOCOLS = new Set(["http:", "https:"]);

/** Returns an absolute https/http URL for a citation, or null when none can be built safely. */
export function citationUrl(c: Pick<Citation, "id_type" | "identifier">): string | null {
  const id = c.identifier.trim();
  if (!id) return null;
  switch (c.id_type) {
    case "DOI":
    case "BIORXIV":
      return /^10\.\d{4,9}\//.test(id) ? `https://doi.org/${id.split("/").map(encodeURIComponent).join("/")}` : null;
    case "PMID":
      return /^\d{1,9}$/.test(id) ? `https://pubmed.ncbi.nlm.nih.gov/${id}/` : null;
    case "PMCID":
      return /^PMC\d{1,9}$/i.test(id) ? `https://pmc.ncbi.nlm.nih.gov/articles/${id.toUpperCase()}/` : null;
    case "ARXIV":
      return /^[A-Za-z0-9./-]{4,40}$/.test(id) ? `https://arxiv.org/abs/${id}` : null;
    case "URL":
      try {
        const u = new URL(id);
        return SAFE_PROTOCOLS.has(u.protocol) && !u.username && !u.password ? u.toString() : null;
      } catch {
        return null;
      }
  }
}

export const CITATION_TYPE_LABEL: Readonly<Record<Citation["id_type"], string>> = {
  DOI: "DOI",
  PMID: "PMID",
  PMCID: "PMCID",
  ARXIV: "arXiv",
  BIORXIV: "bioRxiv",
  URL: "URL",
};

/** Short text for a pill: "DOI 10.1000/xyz", truncated in the middle for long URLs. */
export function citationShortLabel(c: Pick<Citation, "id_type" | "identifier">, max = 48): string {
  const base = `${CITATION_TYPE_LABEL[c.id_type]} ${c.identifier}`;
  if (base.length <= max) return base;
  const keep = max - 1;
  const head = Math.ceil(keep * 0.65);
  return `${base.slice(0, head)}…${base.slice(base.length - (keep - head))}`;
}
