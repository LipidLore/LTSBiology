import ContributionCard from "./ContributionCard";
import type { ThreadNode } from "./logic";

/** Nested public thread of REVIEW / CHALLENGE / EXTEND / ... replies, each level ranked deterministically. */
export default function ThreadTree({ nodes, depth = 1 }: { nodes: readonly ThreadNode[]; depth?: number }) {
  if (nodes.length === 0) return null;
  return (
    <ol className={`disc-thread depth-${Math.min(depth, 4)}`}>
      {nodes.map((n) => (
        <li key={n.item.id}>
          <ContributionCard c={n.item} headingLevel={4} />
          <ThreadTree nodes={n.children} depth={depth + 1} />
        </li>
      ))}
    </ol>
  );
}
