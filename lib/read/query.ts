/**
 * PostgREST query helpers for the Public Read API (task A06).
 * Every value placed inside a logic tree (`and=(...)`, `or(...)`) is double-quoted and escaped, so user input can never
 * change the structure of a filter. Keyset pagination conditions are generated from the endpoint's sort definition,
 * which always ends with the primary key ascending (API_CONTRACT 1.3).
 */
import { ApiError } from "../api/errors";
import { decodeCursor, encodeCursor } from "../contracts/validators";
import { LIMITS } from "../contracts/types";

export type Dir = "asc" | "desc";
export interface SortKey {
  col: string;
  dir: Dir;
  /** Type of the cursor value for this key. */
  kind: "string" | "number";
}

const COL_RE = /^[a-z_][a-z0-9_]*$/;

/** Quote a scalar for use inside a PostgREST logic tree or `in.(...)` list. */
export function lit(v: string | number): string {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new ApiError("VALIDATION_FAILED", "Invalid numeric value.");
    return String(v);
  }
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Postgres array literal element quoting for `cs.{...}` / `ov.{...}` filters. */
export function arrLit(values: string[]): string {
  return `{${values.map((v) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
}

export function inList(values: (string | number)[]): string {
  return `(${values.map(lit).join(",")})`;
}

export function orderParam(keys: SortKey[]): string {
  for (const k of keys) if (!COL_RE.test(k.col)) throw new Error("invalid sort column");
  return keys.map((k) => `${k.col}.${k.dir}`).join(",");
}

/**
 * Keyset condition "row comes strictly after the cursor row" for a multi-column ordering:
 * or(k1 > v1, and(k1 = v1, k2 > v2), ...) with > replaced by < for descending keys.
 */
export function keysetCondition(keys: SortKey[], values: (string | number)[]): string {
  if (keys.length !== values.length || keys.length === 0) throw new Error("keyset arity mismatch");
  const parts = keys.map((k, i) => {
    const eqs = keys.slice(0, i).map((p, j) => `${p.col}.eq.${lit(values[j])}`);
    const cmp = `${k.col}.${k.dir === "asc" ? "gt" : "lt"}.${lit(values[i])}`;
    return eqs.length ? `and(${[...eqs, cmp].join(",")})` : cmp;
  });
  return parts.length === 1 ? parts[0] : `or(${parts.join(",")})`;
}

/** Parse `?limit` and `?cursor` against a sort definition (cursor values must have the declared types). */
export function parsePaging(url: URL, keys: SortKey[]): { limit: number; cursor: (string | number)[] | null } {
  const rawLimit = url.searchParams.get("limit");
  let limit: number = LIMITS.PAGE_DEFAULT;
  if (rawLimit !== null && rawLimit !== "") {
    const n = Number(rawLimit);
    if (!Number.isInteger(n) || n < 1) throw new ApiError("VALIDATION_FAILED", "Invalid limit.", { details: [{ field: "limit", issue: `must be an integer 1..${LIMITS.PAGE_MAX}` }] });
    limit = Math.min(n, LIMITS.PAGE_MAX);
  }
  const raw = url.searchParams.get("cursor");
  if (raw === null || raw === "") return { limit, cursor: null };
  const cur = decodeCursor(raw, keys.length);
  if (!cur || !cur.every((v, i) => typeof v === keys[i].kind)) {
    throw new ApiError("VALIDATION_FAILED", "Invalid cursor.", { details: [{ field: "cursor", issue: "invalid" }] });
  }
  return { limit, cursor: cur };
}

/** Raw sort values of a row (DB representation, full precision) for the next cursor. */
export function cursorOf(row: Record<string, unknown>, keys: SortKey[]): string {
  return encodeCursor(keys.map((k) => {
    const v = row[k.col];
    return k.kind === "number" ? Number(v) : String(v);
  }));
}

/** Small builder over URLSearchParams that keeps complex conditions in one `and=(...)` tree. */
export class Query {
  private readonly p = new URLSearchParams();
  private readonly conds: string[] = [];
  constructor(select: string) {
    this.p.set("select", select);
  }
  /** Top-level filter, e.g. eq("status", "OPEN") -> status=eq.OPEN. Value is not structurally parsed by PostgREST. */
  filter(col: string, op: string, value: string): this {
    if (!COL_RE.test(col)) throw new Error("invalid column");
    this.p.append(col, `${op}.${value}`);
    return this;
  }
  eq(col: string, value: string | number): this {
    return this.filter(col, "eq", String(value));
  }
  /** Add a condition for the `and=(...)` logic tree (already built with lit()). */
  where(cond: string): this {
    this.conds.push(cond);
    return this;
  }
  order(keys: SortKey[]): this {
    this.p.set("order", orderParam(keys));
    return this;
  }
  limit(n: number): this {
    this.p.set("limit", String(n));
    return this;
  }
  offset(n: number): this {
    if (n > 0) this.p.set("offset", String(n));
    return this;
  }
  toString(): string {
    const p = new URLSearchParams(this.p);
    if (this.conds.length) p.set("and", `(${this.conds.join(",")})`);
    // Encode spaces as %20 (never '+') so PostgREST decodes values exactly.
    return p.toString().replace(/\+/g, "%20");
  }
}
