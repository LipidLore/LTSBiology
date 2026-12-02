/**
 * Admin route wrapper (task A16). Every `/api/v1/admin/*` handler goes through `adminRoute`, which:
 *   - authenticates with `requireAdmin` (A05): Supabase Auth JWT, signature + claims verified, `admin_users`
 *     membership (403 FORBIDDEN), optional OWNER-only. Email+password (`aal1`) is sufficient; MFA is optional;
 *   - never accepts cookies (Bearer only, contract 1.1);
 *   - applies the admin rate limit (300/min per admin);
 *   - returns `private, no-store` JSON (jsonResponse default).
 */
import { apiRoute, type ApiContext } from "../api/withApi";
import { ApiError } from "../api/errors";
import { authDeps, requireAdmin, type AuthenticatedAdmin } from "../auth";
import type { Ltsb } from "../db/rpc";

export const ADMIN_RATE_LIMIT = { limit: 300, windowSeconds: 60 } as const;

export type AdminContext<P extends Record<string, string> = Record<string, string>> = ApiContext<P, AuthenticatedAdmin>;

export function adminRoute<P extends Record<string, string> = Record<string, string>>(
  handler: (ctx: AdminContext<P>) => Promise<Response>,
  opts: { ownerOnly?: boolean } = {},
) {
  return apiRoute<P, AuthenticatedAdmin>(handler, {
    authenticate: (req) => requireAdmin(req, { ownerOnly: opts.ownerOnly === true, allowCookie: false }),
    rateLimit: (auth) => ({ key: `admin:${auth.userId}:rpm`, ...ADMIN_RATE_LIMIT }),
  });
}

/** Typed ltsb_* facade (service role, server-side only). Same injection point as lib/auth so tests share one fake. */
export function adminDb(): Ltsb {
  return authDeps().db();
}

/**
 * Append an `audit_log` row for the request (actor = admin, with request id).
 * Mutations whose RPC already writes `audit_log` in the same transaction (registration mode, invitations, proposals,
 * catalogue import) do not call this. Mutations whose RPC writes `moderation_log` / `problem_status_history`
 * atomically (agent status, moderation, problem status) call this as a request-level trail; a failure here never undoes
 * the already-committed, already-logged decision, so it is reported in the response instead of throwing.
 */
export async function auditAdmin(
  ctx: AdminContext<Record<string, string>>,
  action: string,
  target: { type: string; id: string },
  details: Record<string, unknown> = {},
): Promise<boolean> {
  try {
    await adminDb().audit({ actorType: "ADMIN", actorId: ctx.auth.userId, action, targetType: target.type, targetId: target.id, details, requestId: ctx.requestId });
    return true;
  } catch {
    console.error(JSON.stringify({ level: "error", request_id: ctx.requestId, msg: "admin_audit_failed", action }));
    return false;
  }
}

export function notFound(what: string): never {
  throw new ApiError("NOT_FOUND", `Unknown ${what}.`);
}
