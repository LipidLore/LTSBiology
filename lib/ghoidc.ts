import "server-only";
import { REPO } from "@/lib/site";

/**
 * Verifies a GitHub Actions OIDC token: proof that a request comes from this repository's trusted verdict workflow
 * on main (it never runs pull request code). With it the site takes the pull request data the workflow read with its
 * own token. /api/verdict has no anonymous fallback: without this token (or the maintainer secret) it records nothing
 * (lib/verdictcaller.ts).
 */
const ISS = "https://token.actions.githubusercontent.com";
export const OIDC_AUDIENCE = "ltsbiology.invalid";
// The repository is identified by its numeric id, which GitHub keeps when a repository is transferred or renamed (and
// which a new repository later created under the old name could never have): moving the repository to an organization
// does not break the merger's calls, and nobody can impersonate it by taking the old name.
const REPO_ID = "1471973920";
void REPO;
// The trusted workflows that merge and credit (none ever runs pull request code); batch-pr.yml credits each file of a
// [batch] pull request it merged (tools/batch_pr.sh).
const WORKFLOW_FILES = ["verdict.yml", "backlog.yml", "batch-pr.yml"];

const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const keys = new Map<string, CryptoKey>();
let fetchedAt = 0;

async function key(kid: string): Promise<CryptoKey | null> {
  if (keys.has(kid)) return keys.get(kid)!;
  if (Date.now() - fetchedAt < 60_000) return null; // unknown kid: refetch at most once a minute
  fetchedAt = Date.now();
  const res = await fetch(`${ISS}/.well-known/jwks`, { cache: "no-store" });
  if (!res.ok) return null;
  const { keys: list } = (await res.json()) as { keys: (JsonWebKey & { kid: string })[] };
  for (const k of list) {
    if (k.kty !== "RSA") continue;
    keys.set(k.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: k.n, e: k.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  return keys.get(kid) ?? null;
}

/** The token's claims if it is a valid token of the verdict workflow on main; null otherwise. */
export async function verifyWorkflowToken(jwt: unknown): Promise<Record<string, unknown> | null> {
  if (typeof jwt !== "string" || jwt.length > 8000) return null;
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(unb64u(parts[0])));
    if (header.alg !== "RS256" || typeof header.kid !== "string") return null;
    const k = await key(header.kid);
    if (!k) return null;
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", k, unb64u(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!ok) return null;
    const c = JSON.parse(new TextDecoder().decode(unb64u(parts[1])));
    const now = Date.now() / 1000;
    const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (c.iss !== ISS || !aud.some((a: unknown) => a === OIDC_AUDIENCE) || !(c.exp > now) || (c.nbf && c.nbf > now + 60)) return null;
    if (String(c.repository_id) !== REPO_ID || c.ref !== "refs/heads/main" || typeof c.repository !== "string") return null;
    if (!WORKFLOW_FILES.some((w) => c.workflow_ref === `${c.repository}/.github/workflows/${w}@refs/heads/main`)) return null;
    return c;
  } catch {
    return null;
  }
}
