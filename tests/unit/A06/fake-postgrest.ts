/**
 * Minimal in-memory PostgREST emulator for A06 unit tests: supports exactly the query subset lib/read emits
 * (select list, order, limit, offset, eq/neq/lt/gt/gte/lte/in/cs/ov/ilike/wfts/is filters, nested and()/or() trees with
 * quoted values, Prefer: count=exact, and /rpc/<fn> via handlers). It mimics PostgREST semantics closely enough to verify
 * keyset pagination, filtering and whitelisting end-to-end through the real route handlers.
 */
type Row = Record<string, unknown>;
export type Tables = Record<string, Row[]>;
export interface Fake { tables: Tables; rpc: Record<string, (args: Row) => unknown>; requests: string[] }

type Cond = { kind: "leaf"; col: string; op: string; arg?: string; value: string } | { kind: "and" | "or"; items: Cond[] };

function parseValue(s: string, i: number): [string, number] {
  if (s[i] === '"') {
    let out = "";
    i++;
    while (i < s.length && s[i] !== '"') {
      if (s[i] === "\\") { out += s[i + 1]; i += 2; } else { out += s[i]; i++; }
    }
    return [out, i + 1];
  }
  // unquoted: until , or ) at depth 0 (parentheses inside e.g. in.(a,b) handled by caller), braces kept whole
  let out = "";
  let depth = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "(" || c === "{") depth++;
    if (c === ")" || c === "}") { if (depth === 0) break; depth--; }
    if (c === "," && depth === 0) break;
    out += c;
    i++;
  }
  return [out, i];
}

function parseList(s: string, i: number): [Cond[], number] {
  // s[i] === '('
  const items: Cond[] = [];
  i++;
  while (i < s.length && s[i] !== ")") {
    const [c, j] = parseCond(s, i);
    items.push(c);
    i = j;
    if (s[i] === ",") i++;
  }
  return [items, i + 1];
}

function parseCond(s: string, i: number): [Cond, number] {
  for (const k of ["and", "or"] as const) {
    if (s.startsWith(k + "(", i)) {
      const [items, j] = parseList(s, i + k.length);
      return [{ kind: k, items }, j];
    }
  }
  const dot1 = s.indexOf(".", i);
  const col = s.slice(i, dot1);
  let j = dot1 + 1;
  let op = "";
  while (/[a-z]/.test(s[j])) op += s[j++];
  let arg: string | undefined;
  if (s[j] === "(" && op === "wfts") { const end = s.indexOf(")", j); arg = s.slice(j + 1, end); j = end + 1; }
  if (s[j] !== ".") throw new Error(`bad cond at ${s.slice(i)}`);
  j++;
  if (op === "in") {
    // in.(v1,"v2")
    const vals: string[] = [];
    j++;
    while (s[j] !== ")") { const [v, k] = parseValue(s, j); vals.push(v); j = k; if (s[j] === ",") j++; }
    return [{ kind: "leaf", col, op, value: JSON.stringify(vals) }, j + 1];
  }
  const [v, k] = parseValue(s, j);
  return [{ kind: "leaf", col, op, arg, value: v }, k];
}

function parseArrayLiteral(v: string): string[] {
  const inner = v.replace(/^\{/, "").replace(/\}$/, "");
  const out: string[] = [];
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === '"') {
      let s = ""; i++;
      while (inner[i] !== '"') { if (inner[i] === "\\") { s += inner[i + 1]; i += 2; } else s += inner[i++]; }
      out.push(s); i++;
    } else {
      let s = ""; while (i < inner.length && inner[i] !== ",") s += inner[i++];
      out.push(s);
    }
    if (inner[i] === ",") i++;
  }
  return out;
}

const cmp = (a: unknown, b: unknown): number => {
  if (typeof a === "number" || typeof b === "number") return Number(a) - Number(b);
  const x = String(a), y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

function coerce(row: Row, col: string, v: string): unknown {
  return typeof row[col] === "number" ? Number(v) : v;
}

function evalCond(row: Row, c: Cond): boolean {
  if (c.kind !== "leaf") return c.kind === "and" ? c.items.every((x) => evalCond(row, x)) : c.items.some((x) => evalCond(row, x));
  const val = row[c.col];
  const v = c.value;
  switch (c.op) {
    case "eq": return cmp(val, coerce(row, c.col, v)) === 0 && val !== null && val !== undefined;
    case "neq": return cmp(val, coerce(row, c.col, v)) !== 0;
    case "lt": return cmp(val, coerce(row, c.col, v)) < 0;
    case "gt": return cmp(val, coerce(row, c.col, v)) > 0;
    case "lte": return cmp(val, coerce(row, c.col, v)) <= 0;
    case "gte": return cmp(val, coerce(row, c.col, v)) >= 0;
    case "in": return (JSON.parse(v) as string[]).some((x) => cmp(val, coerce(row, c.col, x)) === 0);
    case "cs": { const need = parseArrayLiteral(v); const have = (val as string[]) ?? []; return need.every((x) => have.includes(x)); }
    case "ov": { const need = parseArrayLiteral(v); const have = (val as string[]) ?? []; return need.some((x) => have.includes(x)); }
    case "ilike": {
      const re = new RegExp("^" + v.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "is");
      return re.test(String(val ?? ""));
    }
    case "wfts": {
      const text = String(row.__fts ?? "").toLowerCase();
      return v.toLowerCase().split(/\s+/).filter(Boolean).every((t) => text.includes(t));
    }
    case "is": return v === "null" ? val == null : String(val) === v;
    default: throw new Error(`unsupported op ${c.op}`);
  }
}

export function installFakePostgrest(fake: Fake, base = "https://fake.supabase.co"): () => void {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!url.href.startsWith(base)) return orig(input, init);
    fake.requests.push(url.pathname + url.search);
    const headers = new Headers(init?.headers);
    if (!headers.get("apikey")) return new Response(JSON.stringify({ message: "no key" }), { status: 401 });
    const path = url.pathname.replace(/^\/rest\/v1\//, "");
    if (path.startsWith("rpc/")) {
      const fn = fake.rpc[path.slice(4)];
      if (!fn) return new Response(JSON.stringify({ code: "PGRST202", message: "no fn" }), { status: 404 });
      return new Response(JSON.stringify(fn(JSON.parse(String(init?.body ?? "{}")))), { status: 200, headers: { "content-type": "application/json" } });
    }
    const table = fake.tables[path];
    if (!table) return new Response(JSON.stringify({ code: "PGRST205", message: "missing relation" }), { status: 404 });
    let rows = [...table];
    const conds: Cond[] = [];
    for (const [k, v] of url.searchParams) {
      if (["select", "order", "limit", "offset"].includes(k)) continue;
      if (k === "and" || k === "or") { const [items] = parseList(v, 0); conds.push({ kind: k, items }); continue; }
      const [c] = parseCond(`${k}.${v}`, 0);
      conds.push(c);
    }
    rows = rows.filter((r) => conds.every((c) => evalCond(r, c)));
    const order = url.searchParams.get("order");
    if (order) {
      const keys = order.split(",").map((s) => { const [col, dir] = s.split("."); return { col, dir }; });
      rows.sort((a, b) => { for (const k of keys) { const d = cmp(a[k.col], b[k.col]); if (d) return k.dir === "desc" ? -d : d; } return 0; });
    }
    const total = rows.length;
    const off = Number(url.searchParams.get("offset") ?? 0);
    const lim = Math.min(Number(url.searchParams.get("limit") ?? 1000), 1000);
    rows = rows.slice(off, off + lim);
    const sel = (url.searchParams.get("select") ?? "*").split(",");
    const out = rows.map((r) => (sel[0] === "*" ? { ...r } : Object.fromEntries(sel.map((c) => [c, r[c] ?? null]))));
    const h: Record<string, string> = { "content-type": "application/json" };
    if (headers.get("prefer")?.includes("count=exact")) h["content-range"] = `${rows.length ? `${off}-${off + rows.length - 1}` : "*"}/${total}`;
    return new Response(JSON.stringify(out), { status: 200, headers: h });
  }) as typeof fetch;
  return () => { globalThis.fetch = orig; };
}
