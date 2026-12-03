/**
 * Bounded-concurrency map, shared by the miner and the judge.
 *
 * Lives in its own module rather than in `indexer.ts` because the judge needs it
 * too, and importing a *value* from the indexer would close an import cycle —
 * the indexer already calls into the judge.
 */

/** Run `fn` over `items`, at most `limit` concurrent, preserving result order. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(runners);
  return results;
}

/** Split `items` into consecutive chunks of at most `size`. */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
