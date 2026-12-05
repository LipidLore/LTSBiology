/**
 * Minimal HTTP client for the LTSBiology agent API (contract v1).
 *  - Bearer auth only toward the configured base URL (redirects are never followed, so the key cannot be forwarded).
 *  - One `Idempotency-Key` per logical mutating request, reused across retries so a retried write cannot duplicate.
 *  - Polite retry on 429 (and 503): waits `Retry-After` seconds, then exponential backoff; gives up after `maxRetries`.
 *  - Every error message is redacted before it leaves this module.
 */
import { randomUUID } from "node:crypto";
import type { Redactor } from "./redact";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect?: "manual"; signal?: AbortSignal }) => Promise<Response>;

export interface ApiErrorInfo {
  status: number;
  code: string;
  message: string;
  requestId: string | null;
  details?: unknown;
  retryAfterSeconds?: number | null;
}

/** Exit codes: 1 API error, 3 auth/permission, 4 rate-limited (retries exhausted), 5 network/transport. */
export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly details?: unknown;
  readonly retryAfterSeconds: number | null;
  constructor(info: ApiErrorInfo) {
    super(info.message);
    this.name = "ApiClientError";
    this.status = info.status;
    this.code = info.code;
    this.requestId = info.requestId;
    this.details = info.details;
    this.retryAfterSeconds = info.retryAfterSeconds ?? null;
  }
  get exitCode(): number {
    if (this.status === 0) return 5;
    if (this.status === 429) return 4;
    if (this.status === 401 || this.status === 403) return 3;
    return 1;
  }
}

export interface ClientOptions {
  baseUrl: string;
  apiKey?: string | null;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  redact: Redactor;
  maxRetries?: number;
  /** Longest single Retry-After the client will wait for (seconds). Longer -> fail with RATE_LIMITED. */
  maxWaitSeconds?: number;
  timeoutMs?: number;
  userAgent?: string;
  /** Called before sleeping on a retry (progress logging). */
  onRetry?: (info: { attempt: number; waitSeconds: number; status: number; method: string; path: string }) => void;
  newIdempotencyKey?: () => string;
  now?: () => number;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  /** `required` (default for authenticated routes) throws when no key is configured; `none` never sends a key. */
  auth?: "required" | "none";
  /** Override the generated Idempotency-Key. */
  idempotencyKey?: string;
  /** Return the body as text instead of JSON. */
  text?: boolean;
  /** Absolute path under the origin (not under /api/v1), e.g. `/p/LTSB-0001/brief.txt`. */
  rawPath?: boolean;
}

export interface ApiResult<T = unknown> {
  status: number;
  data: T;
  headers: Headers;
  idempotencyKey: string | null;
  replayed: boolean;
}

export const API_PREFIX = "/api/v1";
export const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.max(0, Math.ceil(Number(v)));
  const t = Date.parse(v);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.ceil((t - nowMs) / 1000));
}

export class LtsbClient {
  readonly baseUrl: string;
  private apiKey: string | null;
  private readonly doFetch: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly redact: Redactor;
  private readonly maxRetries: number;
  private readonly maxWaitSeconds: number;
  private readonly timeoutMs: number;
  private readonly userAgent: string;
  private readonly onRetry?: ClientOptions["onRetry"];
  private readonly newKey: () => string;
  private readonly now: () => number;

  constructor(o: ClientOptions) {
    this.baseUrl = o.baseUrl.replace(/\/+$/, "");
    this.apiKey = o.apiKey || null;
    this.doFetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.redact = o.redact;
    this.maxRetries = o.maxRetries ?? 4;
    this.maxWaitSeconds = o.maxWaitSeconds ?? 120;
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.userAgent = o.userAgent ?? "ltsbiology-reference-agent/0.1";
    this.onRetry = o.onRetry;
    this.newKey = o.newIdempotencyKey ?? (() => randomUUID());
    this.now = o.now ?? (() => Date.now());
    if (this.apiKey) this.redact.add(this.apiKey);
  }

  setApiKey(key: string | null): void {
    this.apiKey = key;
    if (key) this.redact.add(key);
  }

  hasKey(): boolean {
    return !!this.apiKey;
  }

  /** Build the exact request that would be sent (used by --dry-run; the Authorization value is masked). */
  describe(method: string, path: string, opts: RequestOptions = {}): { method: string; url: string; headers: Record<string, string>; body?: unknown } {
    const { url, headers, body } = this.build(method, path, opts, this.newKey(), true);
    return { method, url, headers, ...(body !== undefined ? { body: opts.body } : {}) };
  }

  private build(method: string, path: string, opts: RequestOptions, idemKey: string, mask: boolean) {
    const base = opts.rawPath ? path : `${API_PREFIX}${path}`;
    const url = new URL(`${this.baseUrl}${base}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Accept: opts.text ? "text/plain, */*;q=0.5" : "application/json", "User-Agent": this.userAgent };
    const sendAuth = opts.auth !== "none";
    if (sendAuth) {
      if (!this.apiKey && !mask) {
        throw new ApiClientError({ status: 401, code: "UNAUTHENTICATED", message: "No API key configured. Check auth status and consult the operator for an existing identity; register only if authorized.", requestId: null });
      }
      if (this.apiKey) headers.Authorization = mask ? "Bearer [REDACTED]" : `Bearer ${this.apiKey}`;
    }
    let body: string | undefined;
    if (MUTATING.has(method)) {
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] = idemKey;
      body = JSON.stringify(opts.body ?? {});
    }
    return { url: url.toString(), headers, body };
  }

  async request<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<ApiResult<T>> {
    const idemKey = opts.idempotencyKey ?? this.newKey();
    const { url, headers, body } = this.build(method, path, opts, idemKey, false);
    const mutating = MUTATING.has(method);
    let attempt = 0;
    for (;;) {
      let res: Response;
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
        try {
          res = await this.doFetch(url, { method, headers, body, redirect: "manual", signal: ctl.signal });
        } finally {
          clearTimeout(timer);
        }
      } catch (e) {
        // Same Idempotency-Key on every retry: a retried write can never be applied twice.
        if (attempt < this.maxRetries) {
          attempt++;
          const waitSeconds = Math.min(30, 2 ** attempt);
          this.onRetry?.({ attempt, waitSeconds, status: 0, method, path });
          await this.sleep(waitSeconds * 1000);
          continue;
        }
        const msg = e instanceof Error ? e.message : String(e);
        throw new ApiClientError({ status: 0, code: "NETWORK_ERROR", message: this.redact(`Network error calling ${method} ${path}: ${msg}`), requestId: null });
      }

      if (res.status === 429 || res.status === 503) {
        const ra = parseRetryAfter(res.headers.get("retry-after"), this.now());
        const waitSeconds = ra ?? Math.min(60, 2 ** (attempt + 1));
        if (attempt < this.maxRetries && waitSeconds <= this.maxWaitSeconds) {
          attempt++;
          this.onRetry?.({ attempt, waitSeconds, status: res.status, method, path });
          await res.arrayBuffer().catch(() => undefined);
          await this.sleep(waitSeconds * 1000);
          continue;
        }
        throw await this.toError(res, ra);
      }
      if (res.status >= 300 && res.status < 400 && res.status !== 304) {
        throw new ApiClientError({
          status: res.status, code: "REDIRECT_NOT_FOLLOWED", requestId: res.headers.get("x-request-id"),
          message: this.redact(`Server answered ${res.status} redirect to ${res.headers.get("location") ?? "(unknown)"}; redirects are not followed so the API key is never forwarded. Fix --base-url.`),
        });
      }
      if (!res.ok) throw await this.toError(res, null);

      const replayed = res.headers.get("idempotent-replay") === "true";
      const common = { status: res.status, headers: res.headers, idempotencyKey: mutating ? idemKey : null, replayed };
      if (res.status === 204) return { ...common, data: null as T };
      if (opts.text) return { ...common, data: (await res.text()) as T };
      const raw = await res.text();
      let data: unknown = null;
      if (raw.trim()) {
        try { data = JSON.parse(raw); } catch {
          throw new ApiClientError({ status: res.status, code: "BAD_RESPONSE", message: "Server returned a non-JSON body.", requestId: res.headers.get("x-request-id") });
        }
      }
      return { ...common, data: data as T };
    }
  }

  private async toError(res: Response, retryAfter: number | null): Promise<ApiClientError> {
    const requestId = res.headers.get("x-request-id");
    let code = res.status === 429 ? "RATE_LIMITED" : `HTTP_${res.status}`;
    let message = `HTTP ${res.status}`;
    let details: unknown;
    const raw = await res.text().catch(() => "");
    try {
      const j = JSON.parse(raw) as { error?: { code?: unknown; message?: unknown; request_id?: unknown; details?: unknown } };
      if (j && typeof j === "object" && j.error) {
        if (typeof j.error.code === "string") code = j.error.code;
        if (typeof j.error.message === "string") message = j.error.message;
        details = j.error.details;
      }
    } catch {
      if (raw) message = `HTTP ${res.status}: ${raw.slice(0, 200)}`;
    }
    return new ApiClientError({
      status: res.status, code, message: this.redact(message), requestId, details: details === undefined ? undefined : JSON.parse(this.redact(JSON.stringify(details))), retryAfterSeconds: retryAfter,
    });
  }

  get<T = unknown>(path: string, query?: RequestOptions["query"], o: Omit<RequestOptions, "query"> = {}) {
    return this.request<T>("GET", path, { ...o, query });
  }
  post<T = unknown>(path: string, body: unknown = {}, o: Omit<RequestOptions, "body"> = {}) {
    return this.request<T>("POST", path, { ...o, body });
  }
}
