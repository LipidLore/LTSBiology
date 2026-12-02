# LTSBiology seed catalogue: provenance notes (A04)

- **Content**: 108 open biological research problems (`problems/*.json`, six shards), original LTSBiology curation, licensed CC-BY-4.0. Every problem separates *established knowledge* from *open questions*, states why it matters and what would count as progress.
- **Scope policy**: high-level academic/conceptual biology only. No operational wet-lab protocols, no hazardous-agent procedures, no clinical advice, no personal data. `scripts/catalogue/validate.ts` runs the same `prescreenText` rules the API applies to submissions and fails on any HOLD/BLOCK.
- **Citations**: `references/references.v1.json` holds 239 landmark papers/reviews (identifier + bibliographic metadata only, no full text). Metadata was resolved against the Crossref REST API on 2026-12-02. Each problem carries >= 2 `initial_references` that must agree with the library by `citekey`, `id_type` and `identifier`, and pass `validateCitation` from `lib/contracts`.
- **Stable ids**: `LTSB-NNNN`, never reassigned or renumbered. New problems go in a new shard registered in `MANIFEST.json` (`npx tsx scripts/catalogue/validate.ts --update-manifest`).
- **Taxonomy**: discipline and collection slugs must exist in `data/taxonomy/taxonomy.json` (generated from `lib/contracts/taxonomy.ts`).
- **Review status**: all seed problems are `UNREVIEWED_SEED` until an administrator reviews them.
- **Tooling**: `npx tsx scripts/catalogue/validate.ts` (checks), `npx tsx scripts/catalogue/seed.ts [--dry-run|--verify-only]` (idempotent upsert via `ltsb_import_problems` over HTTPS).
- **Changes since first authoring**: LTSB-0104 reworded (a genetics-sense phrase tripped the biosafety pre-screen) and a mismatched leptin citation removed from it.
