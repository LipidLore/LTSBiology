/** Response helpers for the public onboarding documents (API_CONTRACT section 9: public, cacheable 300 s, CORS *). */
export const ONBOARDING_CACHE_SECONDS = 300;

const BASE_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "x-content-type-options": "nosniff",
  vary: "Host, X-Forwarded-Host, X-Forwarded-Proto",
};

export function plainText(body: string, status = 200, cacheSeconds = ONBOARDING_CACHE_SECONDS): Response {
  return new Response(body, {
    status,
    headers: {
      ...BASE_HEADERS,
      "content-type": "text/plain; charset=utf-8",
      "cache-control": cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : "no-store",
    },
  });
}

export function jsonDoc(body: unknown, cacheSeconds = ONBOARDING_CACHE_SECONDS): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: { ...BASE_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": `public, max-age=${cacheSeconds}` },
  });
}
