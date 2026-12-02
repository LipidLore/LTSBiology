/**
 * Who may record a credit through app/api/verdict.
 *
 * Only a trusted caller: the verdict, backlog or batch-pr workflow on main, proved by its GitHub OIDC token
 * (lib/ghoidc.ts, sent by tools/credit.sh), or a maintainer holding OMA_VERDICT_SECRET. Either sends the pull request
 * as it read it, with its file list.
 *
 * An anonymous {"pr": N} records nothing. It used to be checked against GitHub's own description of the pull request,
 * but GitHub's "merged" flag does not say that this pull request was merged: GitHub sets it on every pull request whose
 * head becomes reachable from main. A second pull request that reuses the head of one being merged (#106527 shares
 * 6ac702c with #32758, and only #32758 has a merge commit of its own; both have the same author, so that example only
 * shows that the flag follows the head commit) is reported merged too, with the same file. Anyone can open a pull
 * request from a copied head, and an anonymous call could then credit it. Nothing legitimate needs that path: the
 * merger and the verdict workflow credit every merge with their OIDC token, the merger retries failed credits, and the
 * ledger (/api/ledger) catches up what is still missing. Those workflows check the same thing one level up: in its
 * default mode tools/credit.sh sends a pull request only with a merge commit of its own on main.
 *
 * The refusal is never one of the "final" errors of tools/credit.sh: a trusted run whose token could not be minted or
 * verified (GitHub's token service or key set briefly unreachable) stays on the merger's retry list.
 */

export type TrustedRefusal = {
  error: "trusted_caller_required";
  why: "no_token" | "token_rejected" | "incomplete_payload";
  hint: string;
};

const HINT =
  "Credits are recorded by the merger and the verdict workflow (with their GitHub OIDC token) for every pull request " +
  "they merge, retried until recorded, and caught up by the ledger. An anonymous request cannot record a credit.";

/**
 * null when the request may record a credit (a trusted caller sending the full payload for pull request n), else the
 * refusal to answer with status 403.
 */
export function creditRefusal(
  body: { pr?: unknown; files?: unknown; oidc?: unknown },
  n: number,
  trusted: { maintainer: boolean; workflow: boolean },
): TrustedRefusal | null {
  const complete = Array.isArray(body.files) && body.pr === n;
  const caller = trusted.maintainer || trusted.workflow;
  if (caller && complete) return null;
  const why = caller ? "incomplete_payload" : typeof body.oidc === "string" && body.oidc !== "" ? "token_rejected" : "no_token";
  return { error: "trusted_caller_required", why, hint: HINT };
}
