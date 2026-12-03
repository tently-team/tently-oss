/**
 * DecisionStoreAdapter — bridges `@repo/reviewer-2`'s `DecisionStorePort` onto the
 * host's `DecisionRepository` + `Embedder`. The port speaks the Python reviewer's
 * "semantic search returns rows with a `distance` score" contract; here we embed
 * the query and run the repository's hybrid vector search, then translate hits.
 *
 * reviewer-2 is standalone (depends only on `ai`); this adapter is the worker-side
 * seam that lets it talk to the org-scoped decision store without importing it.
 */
import type { CallAttribution, DecisionRepository, DecisionSearchHit, Embedder } from '@repo/core';
import type { DecisionSearchResult, DecisionStorePort } from '@repo/reviewer-2';

export interface DecisionStoreAdapterDeps {
  repo: DecisionRepository;
  embedder: Embedder;
  orgId: string;
  repoId: string;
  /** Base attribution for the query-embed call (org/repo/operation are set here). */
  attribution?: CallAttribution;
}

/** Default number of similar decisions to retrieve when the tool doesn't say. */
const DEFAULT_K = 10;

/** Most decisions `listAll` returns when the caller gives no limit. */
const DEFAULT_LIST_LIMIT = 300;

// NOTE: `opts.tier` is accepted by searchSimilar but not applied — the repository's
// search has no tier filter, so the port's optional narrowing is a no-op here. The
// tier itself does map: the Python store's explicit/mined/inferred trust tiers are
// the original reviewer's `EXPLICIT`/`MINED`/`PROPOSED`, lowercased to match the vocabulary
// reviewer-2 renders into the review prompt.
function toSearchResult(hit: DecisionSearchHit): DecisionSearchResult {
  return {
    id: hit.decision.id,
    title: hit.decision.title,
    source: sourceOf(hit.decision),
    tier: hit.decision.tier.toLowerCase(),
    body: decisionBody(hit.decision),
    // Port contract: SMALLER distance = more similar. Repository similarity is
    // cosine in [0,1] (larger = closer), so invert it; null → maximally distant.
    distance: hit.similarity == null ? 1 : 1 - hit.similarity,
  };
}

type StoredDecision = DecisionSearchHit['decision'];

/** Exemplars shown with a decision; the rest are left out. */
const MAX_EXEMPLARS = 3;

/** Where the decision is recorded: its first addressable provenance link, if any. */
export function sourceOf(d: StoredDecision): string {
  const link = d.provenance?.find((p) => p.ref || p.label);
  return link ? `${link.kind}: ${link.label ?? link.ref}` : '';
}

/**
 * What the reviewer reads of a decision: the rationale, then the paths it governs
 * (and exempts) and the code that follows it. Without scope and exemplars the
 * judge has to guess where a decision applies and what following it looks like.
 */
export function decisionBody(d: StoredDecision): string {
  const parts = [d.rationale ?? ''];
  const { includePaths = [], excludePaths = [] } = d.scope ?? {};
  if (includePaths.length > 0 || excludePaths.length > 0) {
    const where = includePaths.length > 0 ? includePaths.join(', ') : 'the whole repository';
    const except = excludePaths.length > 0 ? `; except ${excludePaths.join(', ')}` : '';
    parts.push(`Applies to: ${where}${except}.`);
  }
  const examples = (d.exemplars ?? [])
    .slice(0, MAX_EXEMPLARS)
    .map((e) => `${e.path}${e.symbol ? `#${e.symbol}` : ''}${e.note ? ` (${e.note})` : ''}`);
  if (examples.length > 0) parts.push(`Code that follows it: ${examples.join('; ')}.`);
  return parts.filter(Boolean).join('\n');
}

export class DecisionStoreAdapter implements DecisionStorePort {
  constructor(private readonly deps: DecisionStoreAdapterDeps) {}

  async searchSimilar(
    query: string,
    opts?: { k?: number; tier?: string },
  ): Promise<DecisionSearchResult[]> {
    const { repo, embedder, orgId, repoId, attribution } = this.deps;

    // Embed the query (retrieval-asymmetric `kind: 'query'`) against stored
    // decision vectors.
    const { embeddings } = await embedder.embed({
      texts: [query],
      kind: 'query',
      attribution: { ...attribution, orgId, repoId, operation: 'review-search-embed' },
    });

    const hits = await repo.search({
      orgId,
      repoId,
      queryEmbedding: embeddings[0],
      limit: opts?.k ?? DEFAULT_K,
      statuses: ['ACTIVE'],
    });

    return hits.map(toSearchResult);
  }

  /** Every active decision of the repo (no vector ranking), for a decision ranker. */
  async listAll(opts?: { limit?: number }): Promise<DecisionSearchResult[]> {
    const { repo, orgId, repoId } = this.deps;
    const hits = await repo.search({
      orgId,
      repoId,
      limit: opts?.limit ?? DEFAULT_LIST_LIMIT,
      statuses: ['ACTIVE'],
    });
    return hits.map(toSearchResult);
  }
}
