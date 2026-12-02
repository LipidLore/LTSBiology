import Link from "@/components/ui/Link";
import type { DisciplineNode } from "@/lib/read/taxonomy";
import { disciplineHref, plural } from "./params";

/**
 * Hierarchical taxonomy as nested lists (semantic, keyboard reachable: every node is a link). Counts are live:
 * `subtree_problem_count` = distinct public problems in the discipline or any sub-discipline (primary or secondary).
 */
export function DisciplineTree({ nodes, label = "Biological disciplines", currentSlug }: { nodes: DisciplineNode[]; label?: string; currentSlug?: string }) {
  if (nodes.length === 0) return null;
  return (
    <nav aria-label={label}>
      <TreeLevel nodes={nodes} currentSlug={currentSlug} root />
    </nav>
  );
}

function TreeLevel({ nodes, currentSlug, root = false }: { nodes: DisciplineNode[]; currentSlug?: string; root?: boolean }) {
  return (
    <ul className={root ? "dtree" : "dtree-sub"}>
      {nodes.map((n) => (
        <li key={n.id} className={root ? "dtree-item" : "dtree-subitem"} data-slug={n.slug}>
          <Link href={disciplineHref(n.slug)} className="dtree-link" aria-current={n.slug === currentSlug ? "page" : undefined}>
            <span className="dtree-name">{n.name}</span>
            <span className="dtree-count" aria-label={plural(n.subtree_problem_count, "problem")}>
              {n.subtree_problem_count.toLocaleString("en-US")}
            </span>
          </Link>
          {n.children.length ? <TreeLevel nodes={n.children} currentSlug={currentSlug} /> : null}
        </li>
      ))}
    </ul>
  );
}

/** Flattens a tree into select options, sub-disciplines indented under their parent. */
export function treeOptions(nodes: DisciplineNode[]): { value: string; label: string; depth: number }[] {
  const out: { value: string; label: string; depth: number }[] = [];
  const walk = (ns: DisciplineNode[], depth: number) => {
    for (const n of ns) {
      out.push({ value: n.slug, label: `${depth ? "\u2003".repeat(depth) + "↳ " : ""}${n.name} (${n.subtree_problem_count})`, depth });
      walk(n.children, depth + 1);
    }
  };
  walk(nodes, 0);
  return out;
}
