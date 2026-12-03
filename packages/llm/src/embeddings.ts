import type { EmbedRequest, EmbedResult, Embedder } from '@repo/core';
import OpenAI from 'openai';
import { type LlmConfig, isLlmConfigured, loadLlmConfig } from './config.js';
import { type CostSink, InMemoryCostSink } from './cost.js';

/**
 * The three embedders, one file. `LocalEmbedder` (the default) runs a small
 * open-source model in process; `OpenRouterEmbedder` calls a hosted model; and
 * `NoopEmbedder` returns zero-vectors so the app boots without a key. Which one
 * the app uses is decided by `buildEmbedder` (`factory.ts`) from config.
 *
 * Local, in-process embedder backed by a small open-source sentence model
 * (BGE by default) run via Transformers.js — no API key, no network at call
 * time, no per-call cost, no provider-routing surprises. This is the default
 * embedder: the mining/search path shouldn't depend on a hosted embeddings
 * provider (OpenRouter's embedding coverage is thin and BYOK routing is
 * fragile — see the OpenRouter blocker notes).
 *
 * Dimension handling: BGE models output fewer dims than our `vector(1536)`
 * column (bge-small = 384). We zero-pad every vector up to `dimension`. Padding
 * with zeros is exact for cosine similarity — it changes neither dot products
 * nor L2 norms — so search quality is identical to storing the native vector,
 * and the DB column stays 1536 with no migration. A model whose native output
 * *exceeds* `dimension` is a hard error (we won't silently truncate meaning).
 *
 * The pipeline is loaded lazily on first `embed` (the model download/init is
 * deferred so process startup stays fast) and is injectable for tests.
 */

/** Minimal shape of a Transformers.js feature-extraction pipeline. */
export type FeatureExtractionPipeline = (
  texts: string[],
  opts: { pooling: 'mean'; normalize: boolean },
) => Promise<{ tolist: () => number[][] }>;

export type PipelineLoader = (model: string) => Promise<FeatureExtractionPipeline>;

/**
 * BGE's documented query instruction for short query → passage retrieval.
 * BGE models are retrieval-asymmetric: documents are embedded raw, but a search
 * query should be prefixed with this instruction — skipping it measurably hurts
 * recall. The prefix goes only into the model input; stored vectors and callers
 * never see it, and existing document embeddings need no re-index.
 */
export const BGE_QUERY_INSTRUCTION = 'Represent this sentence for searching relevant passages: ';

/** BGE model ids look like `Xenova/bge-small-en-v1.5` or `BAAI/bge-base-en`. */
function isBgeModel(model: string): boolean {
  return /(^|\/)bge-/i.test(model);
}

/**
 * Default loader: dynamically import Transformers.js and build a
 * feature-extraction pipeline. Imported lazily so the (heavy) dependency and
 * its onnxruntime backend are only pulled in when local embedding is actually
 * used — the OpenRouter path never touches it.
 */
const defaultLoader: PipelineLoader = async (model) => {
  const { pipeline } = await import('@huggingface/transformers');
  const pipe = await pipeline('feature-extraction', model);
  return pipe as unknown as FeatureExtractionPipeline;
};

export class LocalEmbedder implements Embedder {
  readonly dimension: number;
  private readonly model: string;
  private readonly sink: CostSink;
  private readonly load: PipelineLoader;
  private pipe: Promise<FeatureExtractionPipeline> | null = null;

  constructor(opts: {
    model: string;
    dimension: number;
    sink?: CostSink;
    /** Inject a fake pipeline in tests; defaults to the Transformers.js loader. */
    loader?: PipelineLoader;
  }) {
    this.model = opts.model;
    this.dimension = opts.dimension;
    this.sink = opts.sink ?? new InMemoryCostSink();
    this.load = opts.loader ?? defaultLoader;
  }

  /** Load the pipeline once and memoize it (concurrent callers share the promise). */
  private pipeline(): Promise<FeatureExtractionPipeline> {
    if (!this.pipe) this.pipe = this.load(this.model);
    return this.pipe;
  }

  async embed(request: EmbedRequest): Promise<EmbedResult> {
    // An empty batch is a no-op: no model call, no cost.
    if (request.texts.length === 0) {
      return { embeddings: [], model: this.model, inputTokens: 0, costUsd: 0 };
    }

    const startedAt = new Date();
    const start = performance.now();

    // Query-side texts get the BGE instruction prefix (asymmetric retrieval);
    // documents — and any non-BGE model — embed the raw text.
    const inputs =
      request.kind === 'query' && isBgeModel(this.model)
        ? request.texts.map((t) => BGE_QUERY_INSTRUCTION + t)
        : request.texts;

    const pipe = await this.pipeline();
    const output = await pipe(inputs, { pooling: 'mean', normalize: true });
    const raw = output.tolist();
    const latencyMs = performance.now() - start;

    if (raw.length !== request.texts.length) {
      throw new Error(
        `Local embedder returned ${raw.length} vectors for ${request.texts.length} inputs`,
      );
    }

    const embeddings = raw.map((vec, i) => this.fit(vec, i));

    // Local inference is free; record a zero-cost trace so the call is still
    // observable (count, latency, attribution) in the metrics sink.
    const inputTokens = estimateTokens(request.texts);
    this.sink.record({
      model: this.model,
      tier: 'embedding',
      attribution: request.attribution ?? {},
      inputTokens,
      outputTokens: 0,
      cachedInputTokens: 0,
      costUsd: 0,
      costSource: 'free',
      latencyMs,
      startedAt,
    });

    return { embeddings, model: this.model, inputTokens, costUsd: 0 };
  }

  /**
   * Zero-pad (or validate) a native vector up to `dimension`. Padding with
   * zeros preserves cosine similarity exactly. A vector longer than the target
   * is an error — truncation would drop signal silently.
   */
  private fit(vec: number[], index: number): number[] {
    if (vec.length === this.dimension) return vec;
    if (vec.length > this.dimension) {
      throw new Error(
        `Embedding ${index} has length ${vec.length}, exceeds target ${this.dimension} ` +
          `(model '${this.model}'); lower LLM_EMBEDDING_DIM or pick a smaller model`,
      );
    }
    const padded = new Array<number>(this.dimension).fill(0);
    for (let j = 0; j < vec.length; j++) padded[j] = vec[j] as number;
    return padded;
  }
}

/** Rough token estimate (~4 chars/token) — local inference has no billed usage,
 * and hosted providers that omit usage counts fall back to this. */
function estimateTokens(texts: string[]): number {
  const chars = texts.reduce((sum, t) => sum + t.length, 0);
  return Math.ceil(chars / 4);
}

/**
 * OpenRouter-backed embedder — the hosted path (opt in with
 * `LLM_EMBEDDING_PROVIDER=openrouter`). OpenRouter is OpenAI-compatible, so we
 * drive it with the `openai` SDK pointed at its base URL; the injectable client
 * keeps it testable without a network call. The model slug is config-driven
 * (`LLM_MODEL_EMBEDDING`) because OpenRouter's embedding coverage is limited.
 */
export class OpenRouterEmbedder implements Embedder {
  readonly dimension: number;
  private readonly client: OpenAI;
  private readonly config: LlmConfig;
  private readonly sink: CostSink;

  constructor(opts: { config?: LlmConfig; sink?: CostSink; client?: OpenAI } = {}) {
    this.config = opts.config ?? loadLlmConfig();
    this.dimension = this.config.embedding.dimension;
    this.sink = opts.sink ?? new InMemoryCostSink();
    if (opts.client) {
      this.client = opts.client;
    } else {
      if (!isLlmConfigured(this.config)) {
        throw new Error('OPENROUTER_API_KEY is not set; use NoopEmbedder when unconfigured.');
      }
      this.client = new OpenAI({
        apiKey: this.config.openRouterApiKey,
        baseURL: this.config.openRouterBaseUrl,
        defaultHeaders: {
          ...(this.config.appUrl ? { 'HTTP-Referer': this.config.appUrl } : {}),
          'X-Title': this.config.appTitle,
        },
      });
    }
  }

  async embed(request: EmbedRequest): Promise<EmbedResult> {
    const model = this.config.embedding.model;

    // An empty batch is a no-op: no call, no cost.
    if (request.texts.length === 0) {
      return { embeddings: [], model, inputTokens: 0, costUsd: 0 };
    }

    const startedAt = new Date();
    const start = performance.now();

    const response = await this.client.embeddings.create({
      model,
      // Request the fixed dimension so providers that support it (the OpenAI
      // text-embedding-3 family and Gemini's Matryoshka embeddings) return
      // vectors of exactly our length.
      dimensions: this.dimension,
      // Force float encoding. The openai SDK otherwise defaults to base64, which
      // some providers (e.g. Google AI Studio / Gemini embeddings) reject —
      // OpenRouter then returns a 200 with an `{error}` body and no `data`,
      // which would surface here as an opaque "response.data is not iterable".
      encoding_format: 'float',
      input: request.texts,
    });
    const latencyMs = performance.now() - start;

    // The provider may return items out of order; sort by `index` so the result
    // is one vector per input in the same order the caller passed them.
    const ordered = [...response.data].sort((a, b) => a.index - b.index);
    if (ordered.length !== request.texts.length) {
      throw new Error(
        `Embedder returned ${ordered.length} vectors for ${request.texts.length} inputs`,
      );
    }

    const embeddings = ordered.map((item, i) => {
      const vector = item.embedding;
      if (vector.length !== this.dimension) {
        throw new Error(
          `Embedding ${i} has length ${vector.length}, expected ${this.dimension} ` +
            `(model '${model}'); check LLM_EMBEDDING_DIM matches the model's output`,
        );
      }
      return vector;
    });

    // OpenRouter/OpenAI report prompt_tokens for embeddings; if a provider omits
    // usage, estimate from characters so cost is never silently zero.
    const usage = response.usage as { prompt_tokens?: number; total_tokens?: number } | undefined;
    const reportedTokens = usage?.total_tokens ?? usage?.prompt_tokens;
    const inputTokens =
      typeof reportedTokens === 'number' && reportedTokens > 0
        ? reportedTokens
        : estimateTokens(request.texts);

    const costUsd = (inputTokens / 1_000_000) * this.config.embedding.pricePerMillion;

    this.sink.record({
      model,
      tier: 'embedding',
      attribution: request.attribution ?? {},
      inputTokens,
      outputTokens: 0,
      cachedInputTokens: 0,
      costUsd,
      costSource: 'estimate',
      latencyMs,
      startedAt,
    });

    return { embeddings, model, inputTokens, costUsd };
  }
}

/**
 * An embedder that makes no network calls: a zero-vector of the configured
 * `dimension` per input, at zero cost, never throwing. Handed out when the
 * hosted path is selected but `OPENROUTER_API_KEY` is absent, so the app boots
 * and non-embedding paths work in local dev / CI without a key.
 */
export class NoopEmbedder implements Embedder {
  readonly dimension: number;

  constructor(opts: { dimension?: number } = {}) {
    // Default matches the decisions `vector(1536)` column, so a zero-vector is
    // still the right shape for anything that stores it.
    this.dimension = opts.dimension ?? 1536;
  }

  async embed(request: EmbedRequest): Promise<EmbedResult> {
    const embeddings = request.texts.map(() => new Array<number>(this.dimension).fill(0));
    return { embeddings, model: 'noop:embedding', inputTokens: 0, costUsd: 0 };
  }
}
