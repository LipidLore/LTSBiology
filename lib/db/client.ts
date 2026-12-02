/**
 * LTSBiology database client (task A03). Server-only, zero dependencies (plain fetch to Supabase PostgREST),
 * safe in Cloudflare Workers. Every write goes through one SECURITY DEFINER `ltsb_*` RPC (see supabase/migrations).
 *
 *  - getServiceClient(): service-role / secret key. The ONLY client that can read or write anything (RLS denies the rest).
 *    Use it exclusively in route handlers / server components. Never ship its key to a browser.
 *  - getPublicClient(): publishable/anon key. By design (RLS on, no policies, no grants) it can read NOTHING;
 *    it exists for connectivity checks and for the admin login flow (Supabase Auth) only.
 */
import { ApiError } from "../api/errors";
import type { ErrorCode } from "../contracts/types";
import { ERROR_CODE } from "../contracts/types";

if (typeof window !== "undefined" && typeof (globalThis as { document?: unknown }).document !== "undefined") {
  throw new Error("lib/db is server-only and must never be bundled for the browser.");
}

export interface DbEnv {
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  /** New-style Supabase secret key (sb_secret_...), preferred over the legacy service_role JWT when present. */
  SUPABASE_SECRET_KEY?: string;
  SUPABASE_ANON_KEY?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
}

export interface DbClientOptions {
  /** Per-request timeout in ms (default 8000). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Error thrown for database failures. Extends the contract ApiError so apiRoute renders it directly. */
export class DbError extends ApiError {
  /** Raw JSON detail attached by the RPC (e.g. duplicate candidates). */
  readonly data?: unknown;
  readonly pgCode?: string;
  constructor(code: ErrorCode, message: string, opts: { data?: unknown; pgCode?: string; retryAfterSeconds?: number; details?: { field: string; issue: string }[] } = {}) {
    super(code, message, { details: opts.details, retryAfterSeconds: opts.retryAfterSeconds });
    this.name = "DbError";
    this.data = opts.data;
    this.pgCode = opts.pgCode;
  }
}

interface PostgrestErrorBody { code?: string; message?: string; details?: string | null; hint?: string | null }

/** Map a PostgREST error response to a contract error. `LTSB:<CODE>:<message>` comes from ltsb_raise(). */
export function mapDbError(status: number, body: PostgrestErrorBody | null): DbError {
  const msg = body?.message ?? "";
  const m = /^LTSB:([A-Z_]+):([\s\S]*)$/.exec(msg);
  if (m && ERROR_CODE.is(m[1])) {
    let data: unknown;
    if (body?.details) {
      try { data = JSON.parse(body.details); } catch { data = body.details; }
    }
    const details = Array.isArray(data)
      ? data.slice(0, 10).map((d, i) => ({ field: `candidates[${i}]`, issue: typeof d === "object" && d ? JSON.stringify(d) : String(d) }))
      : undefined;
    return new DbError(m[1], m[2], { data, pgCode: body?.code, details, retryAfterSeconds: m[1] === "RATE_LIMITED" ? 60 : undefined });
  }
  const pg = body?.code ?? "";
  if (pg === "23505") return new DbError("CONFLICT", "Conflicting record.", { pgCode: pg });
  if (pg === "23514" || pg === "22P02" || pg === "23502" || pg === "22001" || pg === "23503") {
    return new DbError("VALIDATION_FAILED", "The database rejected the values.", { pgCode: pg });
  }
  if (status >= 500 || status === 0 || pg === "57014") {
    return new DbError("SERVICE_UNAVAILABLE", "Database unavailable.", { pgCode: pg, retryAfterSeconds: 30 });
  }
  return new DbError("INTERNAL", "Unexpected database error.", { pgCode: pg });
}

export class DbClient {
  readonly url: string;
  private readonly key: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(url: string, key: string, opts: DbClientOptions = {}) {
    this.url = url.replace(/\/+$/, "");
    this.key = key;
    this.timeoutMs = opts.timeoutMs ?? 8000;
    this.fetchImpl = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { apikey: this.key, "content-type": "application/json", accept: "application/json", ...extra };
    // Legacy JWT keys go in Authorization too; new sb_* keys are accepted via the apikey header only.
    if (!this.key.startsWith("sb_")) h.authorization = `Bearer ${this.key}`;
    return h;
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(`${this.url}${path}`, { ...init, signal: ctrl.signal });
    } catch {
      throw new DbError("SERVICE_UNAVAILABLE", "Database unreachable.", { retryAfterSeconds: 30 });
    } finally {
      clearTimeout(timer);
    }
  }

  private static async fail(res: Response): Promise<never> {
    let body: PostgrestErrorBody | null = null;
    try { body = (await res.json()) as PostgrestErrorBody; } catch { body = null; }
    throw mapDbError(res.status, body);
  }

  /** Call one `ltsb_*` function with named arguments (PostgREST /rest/v1/rpc/<fn>). */
  async rpc<T = Json>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    if (!/^ltsb_[a-z0-9_]+$/.test(fn)) throw new DbError("INTERNAL", "Invalid RPC name.");
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) if (v !== undefined) clean[k] = v;
    const res = await this.request(`/rest/v1/rpc/${fn}`, { method: "POST", headers: this.headers(), body: JSON.stringify(clean) });
    if (!res.ok) return DbClient.fail(res);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  /**
   * Read rows from a table or view with a PostgREST query string, e.g.
   * select("v_public_problems", "select=id,title&status=eq.OPEN&order=updated_at.desc,id.asc&limit=25").
   * With `count: true` the exact total is returned (Content-Range).
   */
  async select<T = Record<string, Json>>(relation: string, query = "", opts: { count?: boolean } = {}): Promise<{ rows: T[]; count: number | null }> {
    if (!/^[a-z_][a-z0-9_]*$/.test(relation)) throw new DbError("INTERNAL", "Invalid relation name.");
    const extra: Record<string, string> = opts.count ? { prefer: "count=exact" } : {};
    const res = await this.request(`/rest/v1/${relation}${query ? `?${query.replace(/^\?/, "")}` : ""}`, { method: "GET", headers: this.headers(extra) });
    if (!res.ok) return DbClient.fail(res);
    const rows = (await res.json()) as T[];
    let count: number | null = null;
    const range = res.headers.get("content-range");
    if (opts.count && range) {
      const total = range.split("/")[1];
      count = total && total !== "*" ? Number(total) : null;
    }
    return { rows, count };
  }
}

function readEnv(env?: DbEnv): DbEnv {
  if (env) return env;
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return (p?.env ?? {}) as DbEnv;
}

let serviceSingleton: { key: string; client: DbClient } | null = null;

/** Service-role client (server-side only). Throws SERVICE_UNAVAILABLE when the Worker has no database secrets. */
export function getServiceClient(env?: DbEnv, opts?: DbClientOptions): DbClient {
  const e = readEnv(env);
  const url = e.SUPABASE_URL;
  const key = e.SUPABASE_SECRET_KEY || e.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new DbError("SERVICE_UNAVAILABLE", "Database is not configured.", { retryAfterSeconds: 300 });
  if (!env && !opts && serviceSingleton && serviceSingleton.key === url + key) return serviceSingleton.client;
  const client = new DbClient(url, key, opts);
  if (!env && !opts) serviceSingleton = { key: url + key, client };
  return client;
}

/** Publishable/anon client. Under LTSBiology's RLS posture it can read nothing (verified by tests/unit/A03). */
export function getPublicClient(env?: DbEnv, opts?: DbClientOptions): DbClient {
  const e = readEnv(env);
  const url = e.SUPABASE_URL;
  const key = e.SUPABASE_PUBLISHABLE_KEY || e.SUPABASE_ANON_KEY;
  if (!url || !key) throw new DbError("SERVICE_UNAVAILABLE", "Database is not configured.", { retryAfterSeconds: 300 });
  return new DbClient(url, key, opts);
}

export function isDbConfigured(env?: DbEnv): boolean {
  const e = readEnv(env);
  return Boolean(e.SUPABASE_URL && (e.SUPABASE_SECRET_KEY || e.SUPABASE_SERVICE_ROLE_KEY));
}

/** SHA-256 hex via SubtleCrypto (Workers + Node >= 20). Used to hash API keys / invite codes / request bodies before they reach the DB. */
export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}
