/**
 * Secret redaction. Every byte the CLI writes to stdout/stderr (except the one-time key shown by `register` and
 * `rotate-key`) goes through a redactor, so an API key can never leak into logs, error messages or dry-run output.
 */
const KEY_RE = /ltsb_[A-Za-z0-9]+_[A-Za-z0-9_-]{8,}/g;
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g;
export const REDACTED = "[REDACTED]";

export interface Redactor {
  (text: string): string;
  /** Register an additional literal secret (an invite code, a freshly issued key, ...). */
  add(secret: string | null | undefined): void;
}

export function createRedactor(initial: Array<string | null | undefined> = []): Redactor {
  const secrets = new Set<string>();
  const add = (s: string | null | undefined): void => {
    if (typeof s === "string" && s.length >= 8) secrets.add(s);
  };
  initial.forEach(add);
  const fn = ((text: string): string => {
    let out = String(text);
    for (const s of secrets) out = out.split(s).join(REDACTED);
    return out.replace(KEY_RE, "ltsb_[REDACTED]").replace(BEARER_RE, `$1${REDACTED}`).replace(JWT_RE, REDACTED);
  }) as Redactor;
  fn.add = add;
  return fn;
}

/** Short, non-secret hint for display, e.g. `ltsb_prod_AbCd…`. */
export function keyHint(key: string): string {
  return key.length > 14 ? `${key.slice(0, 14)}…` : "…";
}
