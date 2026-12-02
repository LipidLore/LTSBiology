// A09 test helper: a PostgREST-shaped fetch backed by a REAL local PostgreSQL (psql child processes), so the real
// route handlers + lib/db client + A03 SQL run end to end. Each request is a separate connection => real concurrency.
// Supports POST /rest/v1/rpc/<fn> (named args) and GET /rest/v1/<relation>?select=..&col=eq.X&col=gt.X&order=..&limit=N.
import { spawn } from "node:child_process";
import { DbClient } from "../../../lib/db/client";
import { ltsb } from "../../../lib/db/rpc";

const tag = () => `q${crypto.randomUUID().replace(/-/g, "")}q`;
function lit(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number" || typeof v === "boolean") return `'${String(v)}'`;
  const t = tag();
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return `$${t}$${"{" + v.map((x) => JSON.stringify(x)).join(",") + "}"}$${t}$`;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return `$${t}$${s}$${t}$`;
}
const ident = (s: string) => { if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`bad ident ${s}`); return s; };

export function psql(db: string, sql: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn("psql", ["-X", "-Atq", "-v", "ON_ERROR_STOP=1", "-d", db], { env: process.env });
    let out = ""; let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code: code ?? 1, out, err }));
    p.stdin.end(`\\set VERBOSITY verbose\n${sql}\n`);
  });
}

function pgError(err: string): { status: number; body: { code: string; message: string; details: string | null } } {
  const m = /ERROR:\s+([0-9A-Z]{5}):\s+(.*)/.exec(err);
  const d = /DETAIL:\s+(.*)/.exec(err);
  const code = m?.[1] ?? "XX000";
  return { status: code === "P0001" ? 400 : 409, body: { code, message: m?.[2] ?? err.trim(), details: d?.[1] ?? null } };
}

export class PgBridge {
  calls: string[] = [];
  constructor(readonly db: string) {}

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const rpc = /^\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(url.pathname);
    let sql: string;
    if (rpc) {
      const fn = ident(rpc[1]);
      this.calls.push(fn);
      const args = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const named = Object.entries(args).map(([k, v]) => `${ident(k)} => ${lit(v)}`).join(", ");
      sql = `select coalesce(to_jsonb(r), 'null'::jsonb) from public.${fn}(${named}) r;`;
    } else {
      const rel = ident(url.pathname.replace(/^\/rest\/v1\//, ""));
      this.calls.push(`select:${rel}`);
      const cols = (url.searchParams.get("select") ?? "*").split(",").map((c) => (c === "*" ? "*" : ident(c))).join(", ");
      const where: string[] = [];
      let order = ""; let limit = "";
      for (const [k, v] of url.searchParams) {
        if (k === "select") continue;
        if (k === "order") { order = " order by " + v.split(",").map((o) => { const [c, dir] = o.split("."); return `${ident(c)} ${dir === "desc" ? "desc" : "asc"}`; }).join(", "); continue; }
        if (k === "limit") { limit = ` limit ${Number(v) | 0}`; continue; }
        const m = /^(eq|gt|lt|gte|lte)\.(.*)$/.exec(v);
        if (!m) throw new Error(`unsupported filter ${k}=${v}`);
        const op = { eq: "=", gt: ">", lt: "<", gte: ">=", lte: "<=" }[m[1] as "eq"];
        where.push(m[1] === "eq" ? `${ident(k)}::text = ${lit(m[2])}` : `${ident(k)} ${op} ${lit(m[2])}`);
      }
      sql = `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) from (select ${cols} from public.${rel}${where.length ? " where " + where.join(" and ") : ""}${order}${limit}) t;`;
    }
    const r = await psql(this.db, sql);
    if (r.code !== 0) {
      const e = pgError(r.err);
      return new Response(JSON.stringify(e.body), { status: e.status, headers: { "content-type": "application/json" } });
    }
    return new Response(r.out.trim() || "null", { status: 200, headers: { "content-type": "application/json" } });
  };

  client() {
    return ltsb(new DbClient("http://pg.local", "sb_secret_test", { fetchImpl: this.fetch as typeof fetch, timeoutMs: 30000 }));
  }
}
