/**
 * Administrator authentication (task A05) for `/api/v1/admin/*` (A16).
 *
 * Accepts only a Supabase Auth access token of an allow-listed admin:
 *   1. `Authorization: Bearer <jwt>` (API). A secure HttpOnly cookie (`ltsb_admin_at`) is accepted ONLY when the caller
 *      opts in with `{ allowCookie: true }` (server-rendered admin pages); the REST API never reads cookies.
 *   2. Signature verified: ES256/RS256 against the project JWKS (`/auth/v1/.well-known/jwks.json`, cached 10 min);
 *      legacy HS256 with SUPABASE_JWT_SECRET, or (no secret) by asking Supabase Auth `/auth/v1/user` to validate it.
 *   3. Claims: `exp` (60 s skew), `iss` = `<SUPABASE_URL>/auth/v1`, `aud` contains `authenticated`, `role` = authenticated,
 *      `sub` is a UUID.
 *   4. Only TOTP-verified sessions (aal2) are accepted for administration.
 *   5. `sub` MUST be in `admin_users` (via `ltsb_admin_role`), else 403 FORBIDDEN. Admins are only ever added by the
 *      owner with SQL (see supabase/README.md): there is no signup route.
 */
import { ApiError } from "../api/errors";
import { bearerToken } from "../api/request";
import type { AdminRole } from "../contracts/types";
import { authDeps } from "./deps";

export const ADMIN_COOKIE = "ltsb_admin_at";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const JWKS_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_S = 60;

export interface AuthenticatedAdmin {
  kind: "admin";
  userId: string;
  email: string | null;
  role: AdminRole;
  aal: "aal1" | "aal2";
  sessionId: string | null;
}

export interface JwtClaims {
  sub?: string;
  aud?: string | string[];
  iss?: string;
  exp?: number;
  iat?: number;
  role?: string;
  aal?: string;
  email?: string;
  session_id?: string;
  [k: string]: unknown;
}

interface Jwk { kty: string; kid?: string; alg?: string; crv?: string; x?: string; y?: string; n?: string; e?: string; use?: string }

function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJson<T>(part: string): T | null {
  try {
    return JSON.parse(new TextDecoder().decode(b64urlDecode(part))) as T;
  } catch {
    return null;
  }
}

function unauth(msg = "A valid administrator session is required."): ApiError {
  return new ApiError("UNAUTHENTICATED", msg);
}

function supabaseUrl(): string {
  const u = authDeps().env().SUPABASE_URL;
  if (!u) throw new ApiError("SERVICE_UNAVAILABLE", "Authentication is not configured.", { retryAfterSeconds: 300 });
  return u.replace(/\/+$/, "");
}

let jwksCache: { url: string; at: number; keys: Jwk[] } | null = null;
export function clearJwksCache(): void {
  jwksCache = null;
}

async function loadJwks(force = false): Promise<Jwk[]> {
  const url = `${supabaseUrl()}/auth/v1/.well-known/jwks.json`;
  const now = authDeps().now();
  if (jwksCache && jwksCache.url === url && now - jwksCache.at < (force ? 60_000 : JWKS_TTL_MS)) return jwksCache.keys;
  let res: Response;
  try {
    res = await authDeps().fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
  } catch {
    throw new ApiError("SERVICE_UNAVAILABLE", "Authentication service unreachable.", { retryAfterSeconds: 30 });
  }
  if (!res.ok) throw new ApiError("SERVICE_UNAVAILABLE", "Authentication service unavailable.", { retryAfterSeconds: 30 });
  const body = (await res.json().catch(() => null)) as { keys?: Jwk[] } | null;
  const keys = Array.isArray(body?.keys) ? body!.keys : [];
  jwksCache = { url, at: now, keys };
  return keys;
}

async function verifyAsymmetric(alg: string, kid: string | undefined, signingInput: Uint8Array, sig: Uint8Array): Promise<boolean> {
  const pick = (keys: Jwk[]) => keys.find((k) => (kid ? k.kid === kid : true) && (!k.alg || k.alg === alg) && k.use !== "enc");
  let jwk = pick(await loadJwks());
  if (!jwk) jwk = pick(await loadJwks(true)); // key rotation: refresh once
  if (!jwk) return false;
  try {
    if (alg === "ES256") {
      if (jwk.kty !== "EC" || jwk.crv !== "P-256") return false;
      const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig as BufferSource, signingInput as BufferSource);
    }
    if (alg === "RS256") {
      if (jwk.kty !== "RSA") return false;
      const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
      return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig as BufferSource, signingInput as BufferSource);
    }
  } catch {
    return false;
  }
  return false;
}

async function verifyHs256(secret: string, signingInput: Uint8Array, sig: Uint8Array): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, sig as BufferSource, signingInput as BufferSource);
}

/** No JWT secret available: let Supabase Auth validate the token (signature, expiry, session not signed out). */
async function verifyRemotely(token: string): Promise<boolean> {
  const env = authDeps().env();
  const apikey = env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY;
  if (!apikey) return false;
  try {
    const res = await authDeps().fetch(`${supabaseUrl()}/auth/v1/user`, { headers: { apikey, authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch {
    throw new ApiError("SERVICE_UNAVAILABLE", "Authentication service unreachable.", { retryAfterSeconds: 30 });
  }
}

/** Verify a Supabase access token's signature and standard claims. Returns the claims or throws 401. Does NOT check aal/admin. */
export async function verifySupabaseJwt(token: string): Promise<JwtClaims> {
  if (!JWT_RE.test(token)) throw unauth();
  const [h, p, s] = token.split(".");
  const header = decodeJson<{ alg?: string; kid?: string; typ?: string }>(h);
  const claims = decodeJson<JwtClaims>(p);
  if (!header || !claims || typeof claims !== "object") throw unauth();
  const signingInput = new TextEncoder().encode(`${h}.${p}`);
  let sig: Uint8Array;
  try { sig = b64urlDecode(s); } catch { throw unauth(); }
  let valid = false;
  if (header.alg === "ES256" || header.alg === "RS256") {
    valid = await verifyAsymmetric(header.alg, header.kid, signingInput, sig);
  } else if (header.alg === "HS256") {
    const secret = authDeps().env().SUPABASE_JWT_SECRET;
    valid = secret ? await verifyHs256(secret, signingInput, sig) : await verifyRemotely(token);
  } // any other alg (including "none") is rejected
  if (!valid) throw unauth();

  const nowS = Math.floor(authDeps().now() / 1000);
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < nowS) throw unauth("The administrator session has expired.");
  if (typeof claims.iat === "number" && claims.iat - CLOCK_SKEW_S > nowS) throw unauth();
  if (claims.iss !== `${supabaseUrl()}/auth/v1`) throw unauth();
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes("authenticated") || claims.role !== "authenticated") throw unauth();
  if (typeof claims.sub !== "string" || !UUID_RE.test(claims.sub)) throw unauth();
  return claims;
}

function cookieToken(req: Request): string | null {
  const raw = req.headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === ADMIN_COOKIE) return decodeURIComponent(v.join("="));
  }
  return null;
}

export interface AdminAuthOptions {
  /** Require the OWNER role (e.g. registration mode, admin management). */
  ownerOnly?: boolean;
  /** Accept the HttpOnly session cookie (server-rendered admin pages only; never for /api). */
  allowCookie?: boolean;
}

export async function authenticateAdmin(req: Request, opts: AdminAuthOptions = {}): Promise<AuthenticatedAdmin> {
  const token = bearerToken(req) ?? (opts.allowCookie ? cookieToken(req) : null);
  if (!token) throw unauth();
  const claims = await verifySupabaseJwt(token);
  const role = await authDeps().db().adminRole(claims.sub!);
  if (role !== "OWNER" && role !== "MODERATOR") throw new ApiError("FORBIDDEN", "Not an administrator.");
  if (claims.aal !== "aal2") throw new ApiError("MFA_REQUIRED", "Complete two-factor authentication before accessing administration.");
  if (opts.ownerOnly && role !== "OWNER") throw new ApiError("FORBIDDEN", "Owner role required.");
  return {
    kind: "admin",
    userId: claims.sub!,
    email: typeof claims.email === "string" ? claims.email.toLowerCase() : null,
    role,
    aal: claims.aal === "aal2" ? "aal2" : "aal1",
    sessionId: typeof claims.session_id === "string" ? claims.session_id : null,
  };
}

/** Alias used by the launch brief. */
export const requireAdmin = authenticateAdmin;

/** `apiRoute({ authenticate: adminAuthenticator({ ownerOnly: true }) })` */
export const adminAuthenticator = (opts: AdminAuthOptions = {}) => (req: Request) => authenticateAdmin(req, opts);

