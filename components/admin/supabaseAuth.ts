/**
 * Minimal Supabase Auth (GoTrue) REST client for the admin console (task A16). Browser-side only, publishable key only.
 * Email + password sign-in, refresh, password change, sign-out.
 * There is deliberately NO sign-up call: admins are created by the owner (scripts/ops/bootstrap_admin.py) and public
 * sign-up is disabled in the project's Auth settings.
 */
export interface AuthConfig { url: string; publishableKey: string }
export interface Session { access_token: string; refresh_token: string; expires_at: number }

export class AuthError extends Error {}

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
    prepareMfa: async (token: string): Promise<{ factorId: string; secret?: string }> => {
      const user = await call<{ factors?: { id: string; factor_type: string; status: string }[] }>("/user", { token });
      const verified = user.factors?.find(f => f.factor_type === "totp" && f.status === "verified");
      if (verified) return { factorId: verified.id };
      // Remove only incomplete TOTP enrollment attempts. Never remove verified factors.
      for (const f of user.factors ?? []) if (f.factor_type === "totp" && f.status !== "verified") await call("/factors/" + encodeURIComponent(f.id), { method: "DELETE", token });
      const f = await call<{ id: string; totp: { secret: string } }>("/factors", { method: "POST", token, body: JSON.stringify({ factor_type: "totp", friendly_name: "LTSBiology administration" }) });
      return { factorId: f.id, secret: f.totp.secret };
    },
    verifyMfa: async (token: string, factorId: string, code: string) => {
      const path = "/factors/" + encodeURIComponent(factorId);
      const c = await call<{ id: string }>(path + "/challenge", { method: "POST", token, body: "{}" });
      return toSession(await call(path + "/verify", { method: "POST", token, body: JSON.stringify({ challenge_id: c.id, code }) }));
    },
    signIn: async (email: string, password: string) => toSession(await call("/token?grant_type=password", { method: "POST", body: JSON.stringify({ email, password }) })),
    refresh: async (refresh_token: string) => toSession(await call("/token?grant_type=refresh_token", { method: "POST", body: JSON.stringify({ refresh_token }) })),
    changePassword: (token: string, password: string) => call("/user", { method: "PUT", token, body: JSON.stringify({ password }) }),
    signOut: (token: string) => call("/logout", { method: "POST", token, body: "{}" }).catch(() => null),
  };
}
export type Auth = ReturnType<typeof makeAuth>;
