/**
 * Caches a computed JSON value for `ttl` seconds: in this isolate's memory, then in the data centre's Cache API
 * (shared by every isolate there; not billed, unlike Workers Cache). Identical concurrent computations run once.
 * For public, read-only values only.
 */
import * as cfWorkers from "cloudflare:workers";
const MEM = new Map<string, { at: number; value: unknown }>();
const INFLIGHT = new Map<string, Flight>();

/**
 * Identical concurrent computations are shared between requests, but on Workers a promise belongs to the request that
 * created it: once that request has ended (answered, or cancelled because its visitor left), another request awaiting
 * it is rejected with "This promise was created by a request that has since ended, so it can never settle", and the
 * entry was never removed (its finally never ran), so every later request of that isolate failed the same way: 503 on
 * /api/problems, empty live data on pages. A joiner whose computation died that way runs its own; an entry older
 * than FLIGHT_MAX_MS is not joined at all.
 */
export type Flight = { p: Promise<unknown>; at: number };
const FLIGHT_MAX_MS = 15_000;
export const crossRequest = (e: unknown) => e instanceof Error && /request that has since ended|different request context/i.test(e.message);
export function joinFlight<T>(flights: Map<string, Flight>, key: string, again: () => Promise<T>): Promise<T> | null {
  const f = flights.get(key);
  if (!f) return null;
  if (Date.now() - f.at > FLIGHT_MAX_MS) {
    flights.delete(key);
    return null;
  }
  return (f.p as Promise<T>).catch((e) => {
    if (!crossRequest(e)) throw e;
    if (flights.get(key) === f) flights.delete(key);
    return again();
  });
}
const ORIGIN = (process.env.SITE_URL ?? process.env.NEXT_PUBLIC_SITE_URL ?? "https://ltsbiology.invalid").replace(/\/$/, "");

function edgeCache(): Cache | null {
  try {
    return (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default ?? null;
  } catch {
    return null;
  }
}

/** ctx.waitUntil of the current request (cloudflare:workers exports it), or null where the runtime has none. */
function waitUntilFn(): ((p: Promise<unknown>) => void) | null {
  try {
    const w = (cfWorkers as unknown as { waitUntil?: (p: Promise<unknown>) => void }).waitUntil;
    return typeof w === "function" ? w : null;
  } catch {
    return null;
  }
}

type Entry<T> = { at: number; value: T };
const ageOf = (e: { at: number }) => Date.now() - e.at;

function remember(key: string, e: Entry<unknown>) {
  if (MEM.size > 500) MEM.clear();
  MEM.set(key, e);
}

/** The data centre's copy of a key (stored by any isolate there), or null. */
async function fromColo<T>(req: Request): Promise<Entry<T> | null> {
  const cache = edgeCache();
  if (!cache) return null;
  const hit = await cache.match(req).catch(() => undefined);
  return hit ? ((await hit.json().catch(() => null)) as Entry<T> | null) : null;
}

/** Computes the value and stores it in this isolate and in the data centre's cache (kept ttl + keep seconds there, so
 * that readers with staleFor can still use it once it is past ttl; its `at` decides freshness, not the cache's age). */
async function computeAndStore<T>(key: string, req: Request, ttl: number, keep: number, compute: () => Promise<T>): Promise<T> {
  const value = await compute();
  const at = Date.now();
  remember(key, { at, value });
  const cache = edgeCache();
  if (cache) {
    await cache
      .put(req, new Response(JSON.stringify({ at, value }), { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttl + keep}` } }))
      .catch(() => undefined);
  }
  return value;
}

/** A copy another isolate of the data centre stored within ttl is used as is; only without one is the value computed. */
async function fromColoOrCompute<T>(key: string, req: Request, ttl: number, keep: number, compute: () => Promise<T>): Promise<T> {
  const got = await fromColo<T>(req);
  if (got && ageOf(got) < ttl * 1000) {
    remember(key, got);
    return got.value;
  }
  return computeAndStore(key, req, ttl, keep, compute);
}

/**
 * Computations of a key running in this isolate (a background refresh, or one a caller waits for), one per key, so a
 * stale-while-revalidate refresh and a reader that may not be served a stale value never compute the same key twice.
 * Bounded: an entry is only cleared by its promise's finally, which never runs if the waitUntil it lives in is cut off
 * (wall or CPU limit, or a request that has since ended), so an entry older than REFRESH_MAX_MS counts as gone and is
 * replaced; and at most REFRESH_MAX_KEYS keys are tracked at once (past that, a caller computes while it waits, as
 * without staleFor).
 */
const REFRESHING = new Map<string, Flight>();
const REFRESH_MAX_MS = 60_000;
const REFRESH_MAX_KEYS = 64;

function liveRefresh(key: string): Flight | null {
  const f = REFRESHING.get(key);
  if (!f) return null;
  if (ageOf(f) < REFRESH_MAX_MS) return f;
  REFRESHING.delete(key);
  return null;
}

/** Registers a computation of key (null if REFRESH_MAX_KEYS keys are already being computed). */
function track<T>(key: string, run: () => Promise<T>): Flight | null {
  if (REFRESHING.size >= REFRESH_MAX_KEYS) for (const k of [...REFRESHING.keys()]) liveRefresh(k);
  if (REFRESHING.size >= REFRESH_MAX_KEYS) return null;
  const f: Flight = { p: Promise.resolve(), at: Date.now() };
  f.p = run().finally(() => { if (REFRESHING.get(key) === f) REFRESHING.delete(key); });
  REFRESHING.set(key, f);
  return f;
}

/** Starts a background recomputation (after the response, through waitUntil) unless one of this key is running. False
 * when it cannot (no waitUntil in this runtime or request, or too many keys tracked): the caller then waits for the
 * value (joining the computation if one was started). */
function refreshLater<T>(key: string, req: Request, ttl: number, keep: number, compute: () => Promise<T>): boolean {
  const later = waitUntilFn();
  if (!later) return false;
  if (liveRefresh(key)) return true;
  const f = track(key, () => fromColoOrCompute(key, req, ttl, keep, compute));
  if (!f) return false;
  try {
    later(f.p.catch((e) => console.error("cachedJSON refresh", key, e)));
  } catch {
    return false; // no request context to wait in: the caller waits for this computation (it joins REFRESHING)
  }
  return true;
}

/** Waits for the computation of key running in this isolate, or runs one (tracked, so a refresh does not repeat it).
 * Only keys kept past ttl (keepFor/staleFor) are tracked: no other key is ever refreshed in the background, and those
 * behave exactly as before. */
function computeOrJoin<T>(key: string, req: Request, ttl: number, keep: number, compute: () => Promise<T>): Promise<T> {
  if (keep <= 0) return computeAndStore(key, req, ttl, keep, compute);
  const r = liveRefresh(key);
  if (r) {
    return (r.p as Promise<T>).catch((e) => {
      if (crossRequest(e) && REFRESHING.get(key) === r) REFRESHING.delete(key);
      return computeAndStore(key, req, ttl, keep, compute);
    });
  }
  const f = track(key, () => computeAndStore(key, req, ttl, keep, compute));
  return f ? (f.p as Promise<T>) : computeAndStore(key, req, ttl, keep, compute);
}

/**
 * staleFor (seconds, default 0): stale-while-revalidate. Once the value is past ttl, the data centre's copy is read
 * first and used if it is within ttl (another isolate refreshed it). Only when it is not is the newest copy at hand
 * (this isolate's or the data centre's) returned at once if it is younger than ttl + staleFor, and recomputed in the
 * background (1 Dec: the ledger merge behind getSolved, 2-6 s of CPU, ran inside whichever /solved render came first
 * after the 5-minute ttl: the 4 s "cold renders"). Without staleFor a value past ttl is never returned.
 * keepFor (seconds, default staleFor): how long past ttl the data centre keeps its copy, for readers of the same key
 * that pass staleFor. A reader without staleFor whose key is being refreshed in the background waits for that refresh
 * instead of computing the value a second time.
 */
export async function cachedJSON<T>(key: string, ttl: number, compute: () => Promise<T>, opts: { staleFor?: number; keepFor?: number } = {}): Promise<T> {
  const staleFor = Math.max(0, opts.staleFor ?? 0);
  const keep = Math.max(staleFor, opts.keepFor ?? 0);
  const m = MEM.get(key) as Entry<T> | undefined;
  if (m && ageOf(m) < ttl * 1000) return m.value;
  // A reader with staleFor may be answered with a stale value: readers without it never join its flight.
  const flight = staleFor > 0 ? `${key}\u0000stale` : key;
  const running = joinFlight(INFLIGHT, flight, () => cachedJSON(key, ttl, compute, opts));
  if (running) return running;
  const req = new Request(`${ORIGIN}/__json_cache/${encodeURIComponent(key)}`);
  const p = (async () => {
    const got = await fromColo<T>(req);
    if (got && ageOf(got) < ttl * 1000) {
      remember(key, got);
      return got.value;
    }
    if (staleFor > 0) {
      const mine = MEM.get(key) as Entry<T> | undefined;
      const best = mine && (!got || mine.at >= got.at) ? mine : got;
      if (best && ageOf(best) < (ttl + staleFor) * 1000 && refreshLater(key, req, ttl, keep, compute)) {
        if (best !== mine) remember(key, best);
        return best.value;
      }
    }
    return computeOrJoin(key, req, ttl, keep, compute);
  })().finally(() => { if (INFLIGHT.get(flight)?.p === p) INFLIGHT.delete(flight); });
  INFLIGHT.set(flight, { p, at: Date.now() });
  return p as Promise<T>;
}

/** A computed value cachedIfOk may not share: carried through cachedJSON as a rejection, so nothing stores it. */
class Unshared extends Error {
  value: unknown;
  constructor(value: unknown) {
    super("unshared fallback");
    this.value = value;
  }
}
const UNSHARED = new Map<string, Entry<unknown>>();
const UNSHARED_MS = 30_000;

/**
 * cachedJSON for a value that is not always complete: compute answers { value, ok }, and only a value with ok is
 * stored (in this isolate and the data centre, for ttl seconds, with opts as cachedJSON's). A value with ok false (a
 * fallback, such as the database's answer without the ledger when the ledger could not be read) is returned to its
 * callers but never shared with the data centre; this isolate answers with it for UNSHARED_MS (30 s) only, so a lasting
 * failure is neither recomputed on every request nor served for the whole ttl.
 */
export async function cachedIfOk<T>(key: string, ttl: number, compute: () => Promise<{ value: T; ok: boolean }>,
  opts: { staleFor?: number; keepFor?: number } = {}): Promise<{ value: T; ok: boolean }> {
  const f = UNSHARED.get(key) as Entry<T> | undefined;
  if (f && ageOf(f) < UNSHARED_MS) return { value: f.value, ok: false };
  try {
    const value = await cachedJSON(key, ttl, async () => {
      const r = await compute();
      if (!r.ok) throw new Unshared(r.value);
      UNSHARED.delete(key);
      return r.value;
    }, opts);
    return { value, ok: true };
  } catch (e) {
    if (!(e instanceof Unshared)) throw e;
    if (UNSHARED.size > 500) UNSHARED.clear();
    UNSHARED.set(key, { at: Date.now(), value: e.value });
    return { value: e.value as T, ok: false };
  }
}
