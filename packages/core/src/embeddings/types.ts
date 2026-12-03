/**
 * Embedder — the port for turning text into vectors, used to embed decisions at
 * mining time and to embed a diff's intent at review time for `search_decisions`.
 *
 * Declared in `core` (I/O-free) so `reviewer` and mining logic depend on the
 * interface, not a provider SDK. The concrete implementation lives in `@repo/llm`
 * (like the model factory). Callers pass text; the implementation owns model
 * choice, batching, cost, and telemetry.
 */

import type { CallAttribution } from '../llm/types.js';

export interface EmbedRequest {
  /** One or more texts to embed in a single call (implementation batches). */
  texts: string[];
  /**
   * Retrieval side of the texts. Retrieval-asymmetric models (BGE) embed short
   * search queries with an instruction prefix while documents are embedded raw —
   * skipping the prefix is a documented recall hit. `'document'` (the default)
   * stores/compares raw text; pass `'query'` when embedding a search query
   * against stored document vectors. Symmetric text↔text similarity (e.g. title
   * dedup) stays `'document'`.
   */
  kind?: 'query' | 'document';
  attribution?: CallAttribution;
}

export interface EmbedResult {
  /** One vector per input text, in the same order. Each has length `dimension`. */
  embeddings: number[][];
  /** The concrete provider model slug that served the request. */
  model: string;
  /** Total input tokens billed. */
  inputTokens: number;
  /** Estimated cost in USD for this call. */
  costUsd: number;
}

export interface Embedder {
  /**
   * The fixed output dimension. Must match the `vector(N)` column decisions are
   * stored in — a mismatch is a hard error, not a silent truncation.
   */
  readonly dimension: number;
  embed(request: EmbedRequest): Promise<EmbedResult>;
}
