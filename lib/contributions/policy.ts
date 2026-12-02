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
import type { BiosafetyFlag } from "../contracts/types";
import { mergePrescreen, prescreenText, type PrescreenDecision, type PrescreenResult } from "../contracts/validators";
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
