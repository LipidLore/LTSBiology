/** Public links use the configured canonical origin, never untrusted forwarding headers. */
export async function getRequestOrigin(fallback: string): Promise<string> {
  return fallback.replace(/\/+$/, "");
}
