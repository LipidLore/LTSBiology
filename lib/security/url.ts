/**
 * URL safety (task A17). LTSBiology never fetches a submitted URL server-side (SSRF eliminated by design); these helpers
 * decide what may be STORED and what may be RENDERED as a link, and provide the address checks any future fetcher must
 * apply after DNS resolution.
 *
 * - `checkPublicUrl` (lib/contracts, A02) is the storage gate for citation URLs: https only, real public DNS name, no IP
 *   literal, no credentials, default port, no internal suffix.
 * - `safeLinkHref` is the render gate for links: http(s) only, no credentials; javascript:, data:, file:, vbscript:,
 *   blob:, about: and protocol-relative/backslash tricks are rejected.
 * - `isPrivateAddress` classifies an IPv4/IPv6 literal (loopback, RFC 1918, link-local incl. cloud metadata, CGNAT,
 *   multicast, reserved, unique-local, IPv4-mapped IPv6 …).
 */
import { checkPublicUrl } from "../contracts/validators";

export { checkPublicUrl };

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/;
export const DANGEROUS_SCHEMES = ["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "filesystem:", "jar:", "ftp:", "gopher:", "ws:", "wss:"] as const;

/** Normalised http(s) URL safe to put in an <a href>, or null. */
export function safeLinkHref(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 2048 || CONTROL.test(s) || /\s/.test(s)) return null;
  if (s.startsWith("//") || s.startsWith("\\") || s.includes("\\")) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password) return null;
  return u.toString();
}

function parseIpv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((n) => n >= 0 && n <= 255) ? o : null;
}

function privateV4([a, b, c]: number[]): boolean {
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local, cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224 // multicast + reserved + broadcast
  );
}

function expandV6(s: string): number[] | null {
  let x = s.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(x);
  if (v4) {
    const o = parseIpv4(v4[1]);
    if (!o) return null;
    x = x.slice(0, -v4[1].length) + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = x.split("::");
  if (halves.length > 2) return null;
  const parse = (p: string) => (p ? p.split(":") : []).map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  const head = parse(halves[0]);
  const back = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...back].some(Number.isNaN)) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - back.length;
  if (fill < 1) return null;
  return [...head, ...Array<number>(fill).fill(0), ...back];
}

/** True for any non-public IP literal (v4 or v6), or anything that is not a well-formed IP literal. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = parseIpv4(ip);
  if (v4) return privateV4(v4);
  const g = expandV6(ip);
  if (!g || g.length !== 8) return true; // unparseable: treat as unsafe
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return privateV4([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255]); // IPv4-mapped / compatible
  }
  if (g[0] === 0x64 && g[1] === 0xff9b) return privateV4([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255]); // NAT64
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

export type UrlVerdict = { ok: true; url: string } | { ok: false; reason: string };

/** Storage verdict for a user-submitted URL: dangerous scheme first (clear reason), then the contract gate. */
export function classifySubmittedUrl(raw: unknown): UrlVerdict {
  if (typeof raw !== "string") return { ok: false, reason: "NOT_A_STRING" };
  const lower = raw.trim().toLowerCase().replace(CONTROL, "");
  for (const s of DANGEROUS_SCHEMES) if (lower.startsWith(s)) return { ok: false, reason: `SCHEME_${s.slice(0, -1).toUpperCase()}` };
  return checkPublicUrl(raw);
}
