/**
 * Injectable dependencies for lib/auth (task A05). Production uses the real service-role client, global fetch and the
 * Worker environment (process.env under nodejs_compat). Tests swap them with `setAuthDeps` so no network is needed.
 */
import { ltsb, type Ltsb } from "../db/rpc";

export type AuthEnv = Record<string, string | undefined>;

export interface AuthDeps {
  /** Typed ltsb_* RPC facade over the service-role client (server-side only). */
  db: () => Ltsb;
  /** fetch used for Supabase Auth (JWKS / user endpoint). */
  fetch: typeof fetch;
  /** Milliseconds since epoch. */
  now: () => number;
  env: () => AuthEnv;
}

function processEnv(): AuthEnv {
  const p = (globalThis as { process?: { env?: AuthEnv } }).process;
  return p?.env ?? {};
}

const defaults: AuthDeps = {
  db: () => ltsb(),
  fetch: (...a: Parameters<typeof fetch>) => fetch(...a),
  now: () => Date.now(),
  env: processEnv,
};

let current: AuthDeps = defaults;

export const authDeps = (): AuthDeps => current;

/** Override some dependencies (tests). Returns a restore function. */
export function setAuthDeps(d: Partial<AuthDeps>): () => void {
  const prev = current;
  current = { ...current, ...d };
  return () => {
    current = prev;
  };
}

export function resetAuthDeps(): void {
  current = defaults;
}
