/**
 * SearchDecisionsTool — semantic search over the decision store. Mirrors
 * the original Python reviewer's `tools/search_decisions.py`: the model passes a
 * natural-language `query` (+ optional `k`, `tier`) and gets back the top
 * matching decisions with title/source/tier/body/distance.
 */

import type { DecisionStorePort } from '../ports.js';
import { type JsonSchema, type Tool, type ToolResult, err, ok } from './base.js';

/** Trust tiers the Python store recognised — kept for a faithful tool contract. */
const VALID_TIERS = ['explicit', 'mined', 'inferred'] as const;

/** Body length cap when surfacing a decision to the model — Python `_BODY_MAX_CHARS`. */
const BODY_MAX_CHARS = 1200;

function truncateBody(body: string): string {
  return body.length <= BODY_MAX_CHARS ? body : `${body.slice(0, BODY_MAX_CHARS)}\n... [truncated]`;
}

export class SearchDecisionsTool implements Tool {
  readonly name = 'search_decisions';
  readonly description =
    'Search the local decision store for design decisions related to a query. ' +
    'Returns the top-K most similar decisions by semantic similarity, each ' +
    'with title, source, and a distance score (smaller is more similar).';
  readonly inputSchema: JsonSchema = {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Natural-language query describing the topic of interest.',
      },
      k: {
        type: 'integer',
        description: 'Maximum number of results to return.',
        default: 10,
        minimum: 1,
        maximum: 50,
      },
      tier: {
        type: 'string',
        enum: [...VALID_TIERS],
        description: 'Optional filter by trust tier.',
      },
    },
    required: ['query'],
  };

  constructor(private readonly store: DecisionStorePort) {}

  async invoke(args: Record<string, unknown>): Promise<ToolResult> {
    const query = typeof args.query === 'string' ? args.query : '';
    if (!query) return err('missing query', 'search_decisions requires a non-empty query');

    const k = typeof args.k === 'number' ? Math.floor(args.k) : 10;
    const tier = args.tier;
    if (tier !== undefined && !(VALID_TIERS as readonly unknown[]).includes(tier)) {
      return err(
        `invalid tier ${JSON.stringify(tier)}`,
        `tier must be one of ${VALID_TIERS.join('/')}`,
      );
    }

    let results: Awaited<ReturnType<DecisionStorePort['searchSimilar']>>;
    try {
      results = await this.store.searchSimilar(query, { k, tier: tier as string | undefined });
    } catch (error) {
      return err('decision search failed', (error as Error).message);
    }

    const top = results[0];
    return ok(
      top
        ? `${results.length} decision(s) matched query (top distance: ${top.distance.toFixed(3)})`
        : 'no decisions matched query',
      {
        results: results.map((d) => ({
          id: d.id,
          title: d.title,
          source: d.source,
          tier: d.tier,
          body: truncateBody(d.body),
          distance: d.distance,
        })),
      },
    );
  }
}
