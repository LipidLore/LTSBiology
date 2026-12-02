/**
 * Scope / privacy guard for contributions (task A07).
 *
 * Two layers, merged with `mergePrescreen` (worst decision wins):
 *  1. The contract pre-screen `prescreenText` from lib/contracts/validators. Built-in biosafety/clinical
 *     keyword rules are disabled there (too many false positives on legitimate biology research); only
 *     privacy (e-mail/phone) rules run automatically.
 *  2. A small operator-configurable term policy (default: empty). Terms are matched case-insensitively on word
 *     boundaries. They come from `setScopePolicy()` (tests / admin tooling) or from the environment:
 *       LTSB_SCOPE_HOLD_TERMS   comma-separated terms -> HOLD (stored as PENDING_REVIEW for a human moderator)
 *       LTSB_SCOPE_BLOCK_TERMS  comma-separated terms -> BLOCK (422 BIOSAFETY_BLOCKED)
 *     These lists stay off unless an operator sets them explicitly.
 * Decisions are flags only, never a scientific verdict. Logs/responses carry rule ids, never the matched text.
 */
import type { BiosafetyFlag, Citation } from "../contracts/types";
import { mergePrescreen, prescreenText, type PrescreenDecision, type PrescreenResult, type Issue } from "../contracts/validators";
import { authDeps } from "../auth/deps";

export interface ScopeRule {
  /** Stable rule id reported in `rules` (e.g. "POLICY_CLINICAL_SCOPE"). */
  id: string;
  flag: BiosafetyFlag;
  decision: Exclude<PrescreenDecision, "ALLOW">;
  /** Literal terms (not regexes). Matched case-insensitively as whole words/phrases. */
  terms: string[];
}

export interface ScopePolicy {
  rules: ScopeRule[];
}

let override: ScopePolicy | null = null;

/** Install a policy (tests, admin tooling). Returns a restore function. Pass null to fall back to env config. */
export function setScopePolicy(p: ScopePolicy | null): () => void {
  const prev = override;
  override = p;
  return () => {
    override = prev;
  };
}

function splitTerms(v: string | undefined): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter((s) => s.length >= 3 && s.length <= 100);
}

export function currentScopePolicy(): ScopePolicy {
  if (override) return override;
  const env = authDeps().env();
  const rules: ScopeRule[] = [];
  const hold = splitTerms(env.LTSB_SCOPE_HOLD_TERMS);
  const block = splitTerms(env.LTSB_SCOPE_BLOCK_TERMS);
  if (hold.length) rules.push({ id: "POLICY_ENV_HOLD", flag: "OPERATIONAL_WETLAB_PROTOCOL", decision: "HOLD", terms: hold });
  if (block.length) rules.push({ id: "POLICY_ENV_BLOCK", flag: "OPERATIONAL_WETLAB_PROTOCOL", decision: "BLOCK", terms: block });
  return { rules };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function termMatches(text: string, term: string): boolean {
  const pattern = escapeRe(term.trim()).replace(/\s+/g, "\\s+");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_])${pattern}(?:$|[^\\p{L}\\p{N}_])`, "iu").test(text);
}

export function policyScreen(text: string, policy: ScopePolicy = currentScopePolicy()): PrescreenResult {
  const results: PrescreenResult[] = [];
  for (const r of policy.rules) {
    if (r.terms.some((t) => termMatches(text, t))) results.push({ decision: r.decision, flags: [r.flag], rules: [r.id] });
  }
  return mergePrescreen({ decision: "ALLOW", flags: [], rules: [] }, ...results);
}

/** Contract pre-screen + configurable policy. */
export function screenContributionText(text: string): PrescreenResult {
  return mergePrescreen(prescreenText(text), policyScreen(text));
}


/** Keep structured metadata separate from prose. The narrow exception covers publisher-formatted
 * DOI identifiers whose numeric year/article segments collide with phone detection. It does NOT
 * exempt arbitrary URLs, citation titles/quotes, or arbitrary DOI suffixes, and does not change
 * scope-policy or email checks. No matched personal data is returned in diagnostics. */
export interface PublicField { field: string; text: string; citation?: Citation }
export type FieldScreen = PrescreenResult & { details: Issue[] };
const NATURE_ARTICLE_ID = /^10\.1038\/s\d{5}-\d{3}-\d{4,5}-[0-9x]$/i;

export function citationFields(citations: readonly Citation[]): PublicField[] {
  return citations.flatMap((c, i) => [
    { field: "citations[" + i + "].identifier", text: c.identifier, citation: c },
    { field: "citations[" + i + "].title", text: c.title ?? "" },
    { field: "citations[" + i + "].quote", text: c.quote ?? "" },
  ]);
}
export function screenFields(fields: PublicField[]): FieldScreen {
  const details: Issue[] = [];
  const results: PrescreenResult[] = [];
  for (const f of fields) {
    // Preserve all automatic rules, except the phone false positive on this exact structured DOI format.
    const raw = prescreenText(f.text);
    const scholarlyIdentifier = f.citation?.id_type === "DOI" && f.citation.identifier === f.text && NATURE_ARTICLE_ID.test(f.text);
    const rules = scholarlyIdentifier ? raw.rules.filter(r => r !== "PII_PHONE") : raw.rules;
    const adjusted = rules.length === raw.rules.length ? raw :
      { decision: rules.length ? raw.decision : "ALLOW" as const, flags: rules.length ? raw.flags : [], rules };
    const screen = mergePrescreen(adjusted, policyScreen(f.text));
    results.push(screen);
    for (const rule of screen.rules) details.push({ field: f.field, issue: "rule " + rule });
  }
  // Also retain cross-field scope checking, including identifier text.
  const aggregate = policyScreen(fields.map(f => f.text).join("\n"));
  const combinedPrivacy = prescreenText(fields.map(f => f.citation?.id_type === "DOI" && f.citation.identifier === f.text && NATURE_ARTICLE_ID.test(f.text) ? "[validated publisher identifier]" : f.text).join("\n"));
  results.push(combinedPrivacy);
  for(const rule of combinedPrivacy.rules) if(!details.some(d=>d.issue==="rule "+rule)) details.push({field:"body",issue:"rule "+rule});
  results.push(aggregate);
  for (const rule of aggregate.rules) if (!details.some(d => d.issue === "rule " + rule)) details.push({ field: "body", issue: "rule " + rule });
  return { ...mergePrescreen(...results), details };
}

export function structuredFields(value: unknown, path: string): PublicField[] {
  if (typeof value === "string") return [{ field: path, text: value }];
  if (Array.isArray(value)) return value.flatMap((v, i) => structuredFields(v, path + "[" + i + "]"));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v], i) => [
    { field: path, text: k }, ...structuredFields(v, path + "[" + i + "]"),
  ]);
  return [];
}
