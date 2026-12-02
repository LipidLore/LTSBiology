/**
 * API key and invite code primitives (task A05).
 *
 * Agent API key format: `ltsb_<env>_<43 base64url chars>` (32 random bytes from the CSPRNG = 256 bits).
 * Only the SHA-256 hex digest (`key_hash`) and a short display prefix (`key_prefix`) are ever stored.
 * The plain key is returned exactly once (registration / rotation) and is never logged.
 */
import { sha256Hex } from "../db/client";

export const API_KEY_RE = /^ltsb_([a-z]{2,8})_([A-Za-z0-9_-]{43})$/;
export const INVITE_CODE_RE = /^ltsb_inv_[A-Za-z0-9_-]{32}$/;
export const DEFAULT_KEY_ENV = "live";
/** Number of random characters kept in the public prefix (enough to recognise a key, useless for guessing). */
const PREFIX_RANDOM_CHARS = 8;

export interface GeneratedKey {
  /** Plain secret: show once, never store, never log. */
  key: string;
  /** e.g. `ltsb_live_AbC123xY` (stored, shown in GET /agents/me). */
  prefix: string;
  /** SHA-256 hex (stored). */
  hash: string;
}

export function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(byteLength = 32): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return base64url(buf);
}

export function normaliseKeyEnv(env?: string): string {
  const e = (env ?? "").toLowerCase();
  return /^[a-z]{2,8}$/.test(e) && e !== "inv" ? e : DEFAULT_KEY_ENV;
}

export function isApiKeyFormat(s: unknown): s is string {
  return typeof s === "string" && API_KEY_RE.test(s);
}

export function apiKeyPrefix(key: string): string {
  const m = API_KEY_RE.exec(key);
  if (!m) throw new Error("Invalid API key format.");
  return `ltsb_${m[1]}_${m[2].slice(0, PREFIX_RANDOM_CHARS)}`;
}

export async function hashApiKey(key: string): Promise<string> {
  return sha256Hex(key);
}

export async function generateApiKey(env?: string): Promise<GeneratedKey> {
  const key = `ltsb_${normaliseKeyEnv(env)}_${randomToken(32)}`;
  return { key, prefix: apiKeyPrefix(key), hash: await hashApiKey(key) };
}

/** Constant-time comparison of two strings of equal expected length (e.g. hex digests). */
export function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  const n = Math.max(ea.length, eb.length);
  for (let i = 0; i < n; i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

/** Verify a plain key against a stored SHA-256 hex hash in constant time. */
export async function verifyApiKey(key: string, storedHash: string): Promise<boolean> {
  if (!isApiKeyFormat(key) || !/^[0-9a-f]{64}$/i.test(storedHash)) return false;
  return timingSafeEqual(await hashApiKey(key), storedHash.toLowerCase());
}

/* ------------------------------------------------------------------ invite codes (shared with A16) */

export interface GeneratedInvite {
  code: string;
  /** Stored `invitations.code_prefix` (4..16 chars). */
  prefix: string;
  hash: string;
}

export function hashInviteCode(code: string): Promise<string> {
  return sha256Hex(code.trim());
}

/** A16 calls this to create invitations: plain code is returned to the admin once; only prefix + hash are stored. */
export async function generateInviteCode(): Promise<GeneratedInvite> {
  const code = `ltsb_inv_${randomToken(24)}`;
  return { code, prefix: code.slice(0, 13), hash: await hashInviteCode(code) };
}
