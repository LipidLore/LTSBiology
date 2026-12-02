/**
 * Secret detection and redaction (task A17). Used to (1) assert that error envelopes, logs and public responses never
 * carry credentials, and (2) mask anything secret-looking before text is logged.
 * Detection reports rule names only, never the matched value.
 */

export interface SecretRule {
  name: string;
  re: RegExp;
}

/** Value patterns. Global regexes: always reset lastIndex (helpers below do). */
export const SECRET_RULES: readonly SecretRule[] = [
  { name: "ltsb-api-key", re: /\bltsb_(?!inv_)[a-z]{2,8}_[A-Za-z0-9_-]{43}\b/g },
  { name: "ltsb-invite-code", re: /\bltsb_inv_[A-Za-z0-9_-]{32}\b/g },
  { name: "supabase-secret-key", re: /\bsb_secret_[A-Za-z0-9_-]{16,}/g },
  { name: "supabase-access-token", re: /\bsbp_[a-f0-9]{30,}\b/g },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g },
  { name: "bearer-token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g },
  { name: "private-key-block", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
  { name: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/g },
  { name: "postgres-url-with-password", re: /\bpostgres(?:ql)?:\/\/[^\s:@/]+:[^\s@/]{6,}@/gi },
  { name: "llm-provider-key", re: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|xai-[A-Za-z0-9]{20,})\b/g },
];

/** JSON keys that must never appear in a public/error payload. */
export const FORBIDDEN_FIELD_RE = /"(key_hash|code_hash|request_hash|ip_hash|password|encrypted_password|access_token|refresh_token|service_role(?:_key)?|secret_key|jwt_secret|llm_api_key|openai_api_key|anthropic_api_key)"\s*:/i;

/** Rule names that match `text` (empty = clean). */
export function findSecrets(text: string, opts: { allow?: string[] } = {}): string[] {
  const hits: string[] = [];
  for (const r of SECRET_RULES) {
    if (opts.allow?.includes(r.name)) continue;
    r.re.lastIndex = 0;
    if (r.re.test(text)) hits.push(r.name);
    r.re.lastIndex = 0;
  }
  if (FORBIDDEN_FIELD_RE.test(text)) hits.push("forbidden-field");
  return hits;
}

export function containsSecret(text: string, opts: { allow?: string[] } = {}): boolean {
  return findSecrets(text, opts).length > 0;
}

/** Mask every secret-looking value with `[REDACTED:<rule>]`. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const r of SECRET_RULES) {
    r.re.lastIndex = 0;
    out = out.replace(r.re, `[REDACTED:${r.name}]`);
    r.re.lastIndex = 0;
  }
  return out;
}

/** Deep-redact a JSON-like value: forbidden keys are dropped, string values masked. */
export function redactValue(v: unknown): unknown {
  if (typeof v === "string") return redactSecrets(v);
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_FIELD_RE.test(`"${k}":`)) continue;
      out[k] = redactValue(x);
    }
    return out;
  }
  return v;
}

/**
 * Inspect a Response body (cloned, the original stays readable) and report secret findings.
 * `allow` lists rule names legitimately present (only `POST /agents/register` and `rotate-key` return `ltsb-api-key`, once).
 */
export async function responseSecretFindings(res: Response, opts: { allow?: string[] } = {}): Promise<string[]> {
  const text = await res.clone().text();
  const hdrs = [...res.headers.entries()].filter(([k]) => k !== "authorization").map(([k, v]) => `${k}: ${v}`).join("\n");
  return findSecrets(`${hdrs}\n${text}`, opts);
}

/** Safe structured log line: masks secrets in every string field. */
export function safeLog(level: "info" | "warn" | "error", fields: Record<string, unknown>): void {
  const line = JSON.stringify(redactValue({ level, ...fields }));
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
