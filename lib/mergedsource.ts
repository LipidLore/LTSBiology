/**
 * The merged file a credit needs (a reduction's hypotheses, a proof's polarity), for app/api/verdict.
 *
 * GitHub's copy at the merge commit (raw.githubusercontent.com, anonymous) is used whenever it answers. When it does
 * not (since 30 Nov GitHub answers most anonymous reads with 429, and every such credit went to the merger's retry
 * list), the copy sent by the trusted credit workflow (tools/credit.sh, proved by its OIDC token) is used instead: the
 * same workflow already vouches for the merge commit, the file path and the author, and it reads the file at that
 * commit. Its copy comes with its git blob id, checked here, so a damaged copy (transport, encoding) is never used.
 * No other caller can supply a copy: the route passes one only for the trusted payload.
 */

/** Git's object id of a file with this content: sha1("blob <bytes>\0" + bytes), as `git hash-object` prints it. */
export async function gitBlobSha(text: string): Promise<string> {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

export type ClaimedSource = { source: string; blob: string } | null;

/** The trusted payload's copy of the merged file, if it has one whose content matches the blob id sent with it. */
export async function claimedSource(body: { source?: unknown; sourceBlob?: unknown } | null): Promise<ClaimedSource> {
  const source = body?.source, blob = body?.sourceBlob;
  if (typeof source !== "string" || typeof blob !== "string" || !/^[0-9a-f]{40}$/.test(blob) || source.length > 2_000_000) return null;
  return (await gitBlobSha(source)) === blob ? { source, blob } : null;
}

export type MergedSource = { ok: true; src: string; from: "github" | "payload" } | { ok: false; status: number };
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/**
 * GitHub's copy at the merge commit if it answers in time (and it wins over the payload's if the two differ), else the
 * trusted payload's copy, else the status GitHub answered (0: timeout or network error) for a retryable 503.
 * With a payload copy in hand, GitHub gets a short time: a slow GitHub must not make the credit miss credit.sh's 15 s.
 */
export async function mergedSource(url: string, claimed: ClaimedSource, fetcher: Fetcher = fetch): Promise<MergedSource> {
  let status = 0;
  try {
    const res = await fetcher(url, { cache: "no-store", signal: AbortSignal.timeout(claimed ? 3000 : 10000) });
    if (res.ok) {
      const src = await res.text();
      if (claimed && (await gitBlobSha(src)) !== claimed.blob) console.error("merged source: the credit workflow's copy differs from GitHub's", url);
      return { ok: true, src, from: "github" };
    }
    status = res.status;
  } catch {
    status = 0;
  }
  return claimed ? { ok: true, src: claimed.source, from: "payload" } : { ok: false, status };
}
