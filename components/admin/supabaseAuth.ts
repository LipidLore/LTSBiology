/**
 * Minimal Supabase Auth (GoTrue) REST client for the admin console (task A16). Browser-side only, publishable key only.
 * Email + password sign-in, TOTP MFA enrolment / challenge / verify, refresh, password change, sign-out.
 * There is deliberately NO sign-up call: admins are created by the owner (scripts/ops/bootstrap_admin.py) and public
 * sign-up is disabled in the project's Auth settings.
 */
export interface AuthConfig { url: string; publishableKey: string }
export interface Session { access_token: string; refresh_token: string; expires_at: number }
export interface Factor { id: string; factor_type: string; status: "verified" | "unverified"; friendly_name?: string }
export interface Enrollment { id: string; qr_code: string; secret: string; uri: string }

export class AuthError extends Error {}

function claims(token: string): Record<string, unknown> {
  try {
    const p = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(decodeURIComponent(escape(atob(p + "=".repeat((4 - (p.length % 4)) % 4)))));
  } catch {
    return {};
  }
}
export const tokenAal = (t: string): string => String(claims(t).aal ?? "");

export function makeAuth(cfg: AuthConfig) {
  const base = cfg.url.replace(/\/+$/, "") + "/auth/v1";
  async function call<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
    const headers: Record<string, string> = { apikey: cfg.publishableKey, "content-type": "application/json" };
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    const res = await fetch(base + path, { ...init, headers });
    const text = await res.text();
    const body = text ? JSON.parse(text) : null;
    if (!res.ok) throw new AuthError(body?.msg || body?.error_description || body?.message || `Authentication failed (${res.status}).`);
    return body as T;
  }
  const toSession = (b: { access_token: string; refresh_token: string; expires_in: number }): Session => ({
    access_token: b.access_token, refresh_token: b.refresh_token, expires_at: Math.floor(Date.now() / 1000) + Number(b.expires_in ?? 3600),
  });
  return {
    signIn: async (email: string, password: string) => toSession(await call("/token?grant_type=password", { method: "POST", body: JSON.stringify({ email, password }) })),
    refresh: async (refresh_token: string) => toSession(await call("/token?grant_type=refresh_token", { method: "POST", body: JSON.stringify({ refresh_token }) })),
    factors: async (token: string) => ((await call<{ factors?: Factor[] }>("/user", { token })).factors ?? []).filter((f) => f.factor_type === "totp"),
    enroll: async (token: string): Promise<Enrollment> => {
      const b = await call<{ id: string; totp: { qr_code: string; secret: string; uri: string } }>("/factors", {
        method: "POST", token, body: JSON.stringify({ factor_type: "totp", friendly_name: `LTSBiology admin ${new Date().toISOString().slice(0, 16)}`, issuer: "LTSBiology" }),
      });
      return { id: b.id, ...b.totp };
    },
    unenroll: (token: string, factorId: string) => call(`/factors/${encodeURIComponent(factorId)}`, { method: "DELETE", token }),
    verify: async (token: string, factorId: string, code: string): Promise<Session> => {
      const ch = await call<{ id: string }>(`/factors/${encodeURIComponent(factorId)}/challenge`, { method: "POST", token, body: "{}" });
      return toSession(await call(`/factors/${encodeURIComponent(factorId)}/verify`, { method: "POST", token, body: JSON.stringify({ challenge_id: ch.id, code }) }));
    },
    changePassword: (token: string, password: string) => call("/user", { method: "PUT", token, body: JSON.stringify({ password }) }),
    signOut: (token: string) => call("/logout", { method: "POST", token, body: "{}" }).catch(() => null),
  };
}
export type Auth = ReturnType<typeof makeAuth>;
