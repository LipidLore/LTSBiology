/**
 * Request origin helpers (task A10). The origin shown to a visitor (for example in the copyable agent prompt)
 * always comes from the request, never from a hard-coded URL.
 */
const HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i;

/** Pure: derive an origin from forwarded/host headers. Returns null if the headers are missing or malformed. */
export function originFromHeaders(get: (name: string) => string | null | undefined): string | null {
  const first = (v: string | null | undefined) => (v ?? "").split(",")[0].trim();
  const host = first(get("x-forwarded-host")) || first(get("host"));
  if (!host || !HOST_RE.test(host)) return null;
  const protoRaw = first(get("x-forwarded-proto")).toLowerCase();
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const proto = protoRaw === "http" || protoRaw === "https" ? protoRaw : local ? "http" : "https";
  return `${proto}://${host}`;
}
