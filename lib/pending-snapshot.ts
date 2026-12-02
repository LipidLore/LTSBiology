/** Overflow pages are immutable. The legacy root is replaced only after every page is stored. */
export type PendingKv = {
  get(key: string, options: { type: "json"; cacheTtl?: number }): Promise<unknown>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
};

type Feed = "items" | "prs";
type Overflow = { generation: string; count: number };
type Snapshot<T, F extends Feed> = { at: string; overflow?: Overflow } & Record<F, T[]>;
const ROOT_ROWS = 20_000;
const PAGE_ROWS = 4_000;
const ROOT_TTL = 7_200;

export async function writeSnapshot<T>(
  kv: PendingKv, key: string, field: Feed, metadata: { at: string; queue?: unknown }, rows: T[],
) {
  // Existing readers expect the first 20,000 entries in the root. KV accepts
  // 25 MiB per value. Long, escaped rejection reasons can exceed it even below 20,000.
  let first = rows.length <= ROOT_ROWS ? rows : rows.slice(0, ROOT_ROWS);
  let root = JSON.stringify({ ...metadata, [field]: first });
  if (root.length > 7 * 1024 * 1024 && new TextEncoder().encode(root).length > 24 * 1024 * 1024) {
    first = rows.slice(0, PAGE_ROWS);
    root = JSON.stringify({ ...metadata, [field]: first });
  }
  if (rows.length > first.length) {
    const overflow: Overflow = { generation: crypto.randomUUID(), count: rows.length - first.length };
    for (let offset = first.length; offset < rows.length; offset += PAGE_ROWS) {
      const page = (offset - first.length) / PAGE_ROWS;
      const values = rows.slice(offset, offset + PAGE_ROWS);
      await kv.put(`${key}:${overflow.generation}:${page}`, JSON.stringify(values), { expirationTtl: ROOT_TTL + 3600 });
    }
    // KV replicates keys independently. A cold reader that sees the root
    // before one of its pages can still use the previous complete publication.
    const previous = await kv.get(key, { type: "json", cacheTtl: 60 });
    if (previous) await kv.put(`${key}:${overflow.generation}:previous`, JSON.stringify(previous), { expirationTtl: ROOT_TTL });
    root = JSON.stringify({ ...metadata, [field]: first, overflow });
  }
  await kv.put(key, root, { expirationTtl: ROOT_TTL });
}

export async function readSnapshot<T, F extends Feed, S extends Snapshot<T, F>>(
  kv: PendingKv, key: string, field: F,
): Promise<S | null> {
  const root = await kv.get(key, { type: "json", cacheTtl: 60 }) as S | null;
  if (!root?.overflow) return root;
  try {
    return await loadPages(kv, key, field, root);
  } catch (error) {
    const previous = await kv.get(`${key}:${root.overflow.generation}:previous`, { type: "json", cacheTtl: 60 }) as S | null;
    if (!previous || !(Date.now() - Date.parse(previous.at) < ROOT_TTL * 1000)) throw error;
    return loadPages(kv, key, field, previous);
  }
}

async function loadPages<T, F extends Feed, S extends Snapshot<T, F>>(kv: PendingKv, key: string, field: F, root: S): Promise<S> {
  for await (const values of overflowPages<T, F>(kv, key, field, root, 4)) root[field].push(...values);
  return root;
}

/** Walk one complete published generation without retaining its overflow pages in memory. */
export async function* snapshotPages<T, F extends Feed>(kv: PendingKv, key: string, field: F): AsyncGenerator<T[]> {
  const root = await kv.get(key, { type: "json", cacheTtl: 60 }) as Snapshot<T, F> | null;
  if (!root) return;
  yield root[field];
  yield* overflowPages<T, F>(kv, key, field, root, 1);
}

async function* overflowPages<T, F extends Feed>(
  kv: PendingKv, key: string, field: F, root: Snapshot<T, F>, batchSize: number,
): AsyncGenerator<T[]> {
  if (!root.overflow) return;
  const { count, generation } = root.overflow;
  if (![ROOT_ROWS, PAGE_ROWS].includes(root[field].length) || !Number.isSafeInteger(count) || count <= 0 ||
      typeof generation !== "string" || !/^[0-9a-f-]{36}$/.test(generation)) throw new Error("Invalid pending manifest");
  // Keep each request on one generation, even if a new publish finishes during the read.
  // A missing page is a failed read; never report the prefix as a complete snapshot.
  const pageCount = Math.ceil(count / PAGE_ROWS);
  for (let firstPage = 0; firstPage < pageCount; firstPage += batchSize) {
    const pages = await Promise.all(Array.from({ length: Math.min(batchSize, pageCount - firstPage) }, (_, i) =>
      kv.get(`${key}:${generation}:${firstPage + i}`, { type: "json", cacheTtl: 60 })));
    for (const [i, values] of pages.entries()) {
      const expected = Math.min(PAGE_ROWS, count - (firstPage + i) * PAGE_ROWS);
      if (!Array.isArray(values) || values.length !== expected) throw new Error("Missing pending page");
      yield values;
    }
  }
}
