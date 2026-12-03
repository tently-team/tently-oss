import type { DecisionRepository, Embedder } from '@repo/core';
import { findNearDuplicate, normalizeTitle } from '@repo/core';

/**
 * The decision a candidate would duplicate, as shown in the import preview and
 * reported by the batch save.
 */
export interface DuplicateRef {
  id: string;
  title: string;
  /** Title cosine, or 1 for an exact normalized-title match. */
  similarity: number;
}

interface Candidate {
  title: string;
  /** Title+rationale vector — the same space stored decisions are indexed in. */
  storeEmbedding: number[] | null;
}

/** What one dedupe pass learned about a list of candidates, index-aligned to it. */
export interface DuplicateScan {
  /** The stored decision each candidate repeats, or `null` when it is new. */
  existing: (DuplicateRef | null)[];
  /**
   * Title embeddings for each candidate. Handed back so the caller can also
   * compare candidates against *each other* — twins inside one request never
   * reach the store lookup, and re-embedding them would be pure waste.
   */
  titleEmbeddings: (number[] | null)[];
}

/**
 * How many vector-recall queries may be in flight at once. One `search` per
 * candidate is correct but a 50-row batch fired as a single `Promise.all` puts 50
 * concurrent pgvector scans on a shared pool inside one request; this trades a
 * little wall-clock for a bounded footprint.
 */
const RECALL_CONCURRENCY = 6;

/** `Promise.all` with a ceiling on in-flight work. Results stay index-aligned. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T, i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** True when every component is 0 — what `NoopEmbedder` returns with no API key. */
function isZeroVector(vec: number[] | null): boolean {
  return vec === null || vec.every((x) => x === 0);
}

/**
 * For each candidate, the existing ACTIVE/PROPOSED decision in this repo that says
 * the same thing — or `null`. This is the API-side half of the dedupe the worker
 * already does while mining (`storeMinedDecisions`), so a rule can't enter the
 * store twice just because it came in through the dashboard instead of the miner.
 *
 * Two recall passes, cheapest first:
 *
 * 1. **Exact normalized title**, in one indexless-but-tiny query for the whole
 *    candidate list. Deterministic and embedder-free — with `NoopEmbedder` every
 *    vector is zero, pgvector's `<=>` yields NaN and vector ranking degenerates to
 *    an arbitrary page, so this pass is the only thing standing between an unkeyed
 *    deployment and duplicate rows.
 * 2. **Vector recall**, only for the candidates pass 1 missed and only when the
 *    embedder is real: pgvector finds the few nearest decisions by the stored
 *    title+rationale vector, then the match is confirmed on **titles** alone
 *    (`findNearDuplicate`), because rationale prose dilutes "is this the same
 *    rule?". Bounded concurrency; no LLM spend.
 */
export async function findExistingDuplicates(args: {
  decisions: DecisionRepository;
  embedder: Embedder;
  orgId: string;
  repoId: string;
  candidates: Candidate[];
  operation: string;
}): Promise<DuplicateScan> {
  const { decisions, embedder, orgId, repoId, candidates } = args;
  if (candidates.length === 0) return { existing: [], titleEmbeddings: [] };

  const attribution = { orgId, repoId, operation: args.operation };
  const titleRes = await embedder.embed({ texts: candidates.map((c) => c.title), attribution });
  const titleEmbeddings = candidates.map((_, i) => titleRes.embeddings[i] ?? null);

  // Pass 1 — exact normalized title, one query for every candidate at once.
  const keys = candidates.map((c) => normalizeTitle(c.title));
  const exactRows = await decisions.findByNormalizedTitles({
    orgId,
    repoId,
    normalizedTitles: keys,
    statuses: ['ACTIVE', 'PROPOSED'],
  });
  const exactByKey = new Map(exactRows.map((row) => [normalizeTitle(row.title), row]));

  const existing: (DuplicateRef | null)[] = candidates.map((_, i) => {
    const hit = exactByKey.get(keys[i] as string);
    return hit ? { id: hit.id, title: hit.title, similarity: 1 } : null;
  });

  // Pass 2 — vector recall for what's left. Skipped entirely under a no-op
  // embedder, where the ranking carries no signal and the queries are pure cost.
  const unresolved = candidates
    .map((candidate, i) => ({ candidate, i }))
    .filter(({ candidate, i }) => existing[i] === null && !isZeroVector(candidate.storeEmbedding));
  if (unresolved.length === 0) return { existing, titleEmbeddings };

  const hitsPerCandidate = await mapWithConcurrency(
    unresolved,
    RECALL_CONCURRENCY,
    ({ candidate }) =>
      decisions.search({
        orgId,
        repoId,
        queryEmbedding: candidate.storeEmbedding as number[],
        statuses: ['ACTIVE', 'PROPOSED'],
        limit: 3,
      }),
  );

  // Hits repeat across candidates (a doc's rules cluster), so their titles are
  // embedded once for the whole pass.
  const hitTitleById = new Map<string, string>();
  for (const hits of hitsPerCandidate) {
    for (const hit of hits) hitTitleById.set(hit.decision.id, hit.decision.title);
  }
  const hitIds = [...hitTitleById.keys()];
  const hitEmbeddings =
    hitIds.length === 0
      ? []
      : (
          await embedder.embed({
            texts: hitIds.map((id) => hitTitleById.get(id) as string),
            attribution,
          })
        ).embeddings;
  const hitVectorById = new Map(hitIds.map((id, i) => [id, hitEmbeddings[i] ?? null]));

  unresolved.forEach(({ i }, slot) => {
    const others = (hitsPerCandidate[slot] ?? []).map((hit) => ({
      id: hit.decision.id,
      title: hit.decision.title,
      titleEmbedding: hitVectorById.get(hit.decision.id) ?? null,
    }));
    const found = findNearDuplicate(
      { title: candidates[i]?.title ?? '', titleEmbedding: titleEmbeddings[i] ?? null },
      others,
    );
    existing[i] = found
      ? { id: found.match.id, title: found.match.title, similarity: found.similarity }
      : null;
  });

  return { existing, titleEmbeddings };
}

/** A candidate already kept in this request, for comparison against later ones. */
export interface KeptCandidate {
  title: string;
  titleEmbedding: number[] | null;
  /** The stored row it became, once created. Absent while it's still a preview. */
  ref?: DuplicateRef;
}

/**
 * The earlier candidate in *this* request that says the same rule, or `null`. The
 * store lookup can't see a row created moments ago in the same loop, and a
 * document routinely restates one rule in two wordings — so the same
 * title-normalize-then-cosine rule is applied within the request too, not just
 * against the store.
 */
export function findTwinInRequest(
  candidate: { title: string; titleEmbedding: number[] | null },
  kept: KeptCandidate[],
): KeptCandidate | null {
  const found = findNearDuplicate(candidate, kept);
  return found ? found.match : null;
}
