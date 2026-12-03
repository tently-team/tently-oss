import type { OpenRouterProvider } from '@openrouter/ai-sdk-provider';
import type { CallAttribution, Embedder, ModelTier } from '@repo/core';
import type { LanguageModel } from 'ai';
import { type LlmConfig, isLlmConfigured, loadLlmConfig } from './config.js';
import {
  type CostSink,
  InMemoryCostSink,
  MultiCostSink,
  TraceUsageSink,
  buildCostSink,
} from './cost.js';
import { LocalEmbedder, NoopEmbedder, OpenRouterEmbedder } from './embeddings.js';
import { type KeyFailoverEvent, PrimaryKeyBreaker } from './failover.js';
import { buildLanguageModel, createOpenRouterProvider, noopLanguageModel } from './model.js';
import {
  type LanguageModelV4,
  type ResolveOrgApiKey,
  cachedOrgKeyResolver,
  lazyLanguageModel,
} from './org-key.js';

/** A tier→model resolver, bound to a job's cost sink and attribution. */
export type GetModel = (tier: ModelTier, attribution?: CallAttribution) => LanguageModel;

export interface BuildRouterResult {
  /**
   * Cost-tracking model factory. Callers drive it with the AI SDK directly
   * (`generateText` in the reviewer, `generateObject` in the indexer); the
   * returned `LanguageModel` records to the layered cost sink. A no-op model
   * when unconfigured, so the loop terminates on the first (empty) turn.
   */
  getModel: GetModel;
  /**
   * In-memory event sink for tests/scripts, layered under any backend sink.
   * Unbounded unless `metricsMaxEvents` is set — long-lived processes set it.
   */
  metrics: InMemoryCostSink;
  /** Per-trace spend totals (numbers only, bounded): how the worker costs one review. */
  usage: TraceUsageSink;
  /**
   * Whether real models can be handed out at all: the platform key is set, or an
   * org-key resolver was supplied (so BYOK orgs work even without a platform key).
   */
  configured: boolean;
  /** Whether the platform `OPENROUTER_API_KEY` is set (the fallback for orgs without a key). */
  platformConfigured: boolean;
  /**
   * Whether platform calls fail over to `OPENROUTER_API_KEY_FALLBACK` when our
   * key is rejected, out of credits or rate limited (`failover.ts`).
   */
  failoverConfigured: boolean;
  /** Flush queued telemetry before a short-lived worker job exits. */
  flush(): Promise<void>;
}

export interface BuildRouterOptions {
  env?: NodeJS.ProcessEnv;
  config?: LlmConfig;
  /**
   * Bring-your-own-key: resolves an org's own OpenRouter key (plaintext) or null.
   * When given, every model requested with `attribution.orgId` bills that org's
   * key if it has one, else the platform key, else the no-op model. Lookups are
   * cached per org for {@link ORG_KEY_CACHE_TTL_MS} and deduped.
   */
  resolveOrgApiKey?: ResolveOrgApiKey;
  /** Override the org-key cache TTL (tests). */
  orgKeyCacheTtlMs?: number;
  /**
   * Cap on events `metrics` retains (each holds a full prompt + response).
   * Unbounded by default for scripts and tests; the worker passes 0.
   */
  metricsMaxEvents?: number;
  /**
   * Called when a platform call moves to the backup key — someone should top up
   * or replace ours. The apps report it to Sentry; this package stays free of it.
   */
  onKeyFailover?: (event: KeyFailoverEvent) => void;
}

/** Bound on distinct per-key providers kept alive; cleared wholesale past it. */
const MAX_CACHED_PROVIDERS = 500;

/**
 * Builds the model factory from env: cost-tracking OpenRouter models when keyed
 * (with a Langfuse sink if those keys are present too), or no-op models
 * otherwise. An in-memory metrics sink is always layered in so cost is
 * observable locally and in tests regardless of whether Langfuse is configured.
 *
 * With `resolveOrgApiKey`, models requested for an org are lazy: the key is
 * resolved at call time (see `org-key.ts`), so `getModel` stays synchronous.
 */
export function buildLlmRouter(opts: BuildRouterOptions = {}): BuildRouterResult {
  const env = opts.env ?? process.env;
  const config = opts.config ?? loadLlmConfig(env);
  const metrics = new InMemoryCostSink({ maxEvents: opts.metricsMaxEvents });
  const usage = new TraceUsageSink();
  const platformConfigured = isLlmConfigured(config);

  if (!platformConfigured && !opts.resolveOrgApiKey) {
    return {
      getModel: (tier) => noopLanguageModel(`noop:${tier}`),
      metrics,
      usage,
      configured: false,
      platformConfigured: false,
      failoverConfigured: false,
      flush: () => metrics.flush(),
    };
  }

  const backendSink = buildCostSink(env);
  const sinks: CostSink[] =
    backendSink instanceof InMemoryCostSink ? [metrics, usage] : [metrics, usage, backendSink];
  const sink = new MultiCostSink(sinks);
  // One provider instance shared by every platform-keyed model built here so they
  // all record to the same sink and `flush()` covers everything.
  const platformProvider = platformConfigured ? createOpenRouterProvider(config) : null;
  // The backup key, for platform calls only (never a workspace's own key). One
  // breaker for the process: once our key fails, every model skips it a while.
  const failover =
    platformProvider && config.openRouterFallbackApiKey
      ? {
          provider: createOpenRouterProvider({
            ...config,
            openRouterApiKey: config.openRouterFallbackApiKey,
          }),
          breaker: new PrimaryKeyBreaker(),
          onFailover: opts.onKeyFailover,
        }
      : undefined;

  const platformModel = (tier: ModelTier, attribution?: CallAttribution): LanguageModel =>
    platformProvider
      ? buildLanguageModel({
          config,
          sink,
          tier,
          attribution,
          provider: platformProvider,
          keySource: 'platform',
          failover,
        })
      : noopLanguageModel(`noop:${tier}`);

  const resolveOrgApiKey = opts.resolveOrgApiKey;
  if (!resolveOrgApiKey) {
    return {
      getModel: platformModel,
      metrics,
      usage,
      configured: true,
      platformConfigured,
      failoverConfigured: failover !== undefined,
      flush: () => sink.flush(),
    };
  }

  const resolveKey = cachedOrgKeyResolver(resolveOrgApiKey, { ttlMs: opts.orgKeyCacheTtlMs });
  // One provider per distinct org key (cheap objects, but reused across calls).
  const providers = new Map<string, OpenRouterProvider>();
  const providerFor = (apiKey: string): OpenRouterProvider => {
    let provider = providers.get(apiKey);
    if (!provider) {
      if (providers.size >= MAX_CACHED_PROVIDERS) providers.clear();
      provider = createOpenRouterProvider({ ...config, openRouterApiKey: apiKey });
      providers.set(apiKey, provider);
    }
    return provider;
  };

  const getModel: GetModel = (tier, attribution) => {
    const orgId = attribution?.orgId;
    if (!orgId) return platformModel(tier, attribution);

    // Memoize the concrete model per resolved key, so a model handed to a long
    // agent loop isn't rebuilt every turn yet still follows a replaced key.
    let memo: { apiKey: string | null; model: LanguageModelV4 } | null = null;
    return lazyLanguageModel({
      provider: 'openrouter',
      modelId: config.models[tier],
      resolve: async () => {
        const apiKey = await resolveKey(orgId);
        if (memo && memo.apiKey === apiKey) return memo.model;
        const model = (
          apiKey
            ? buildLanguageModel({
                config,
                sink,
                tier,
                attribution,
                provider: providerFor(apiKey),
                keySource: 'org',
              })
            : platformModel(tier, attribution)
        ) as LanguageModelV4;
        memo = { apiKey, model };
        return model;
      },
    });
  };

  return {
    getModel,
    metrics,
    usage,
    configured: true,
    platformConfigured,
    failoverConfigured: failover !== undefined,
    flush: () => sink.flush(),
  };
}

export interface BuildEmbedderResult {
  embedder: Embedder;
  /** Always-present in-memory sink for metrics/tests, layered under any backend sink. */
  metrics: InMemoryCostSink;
  configured: boolean;
  /** Flush queued telemetry before a short-lived worker job exits. */
  flush(): Promise<void>;
}

/**
 * Builds the embedder from env. The default provider is `local` — a small
 * open-source model run in process (no key, no network, no cost), which is
 * always "configured". With `LLM_EMBEDDING_PROVIDER=openrouter` it builds a
 * hosted `OpenRouterEmbedder` when keyed, or a `NoopEmbedder` (zero vectors)
 * when unkeyed so the app still boots. An in-memory metrics sink is always
 * layered in so embedding calls are observable regardless of Langfuse.
 */
export function buildEmbedder(
  opts: {
    env?: NodeJS.ProcessEnv;
    config?: LlmConfig;
    /** Cap on events `metrics` retains; unbounded by default (see buildLlmRouter). */
    metricsMaxEvents?: number;
  } = {},
): BuildEmbedderResult {
  const env = opts.env ?? process.env;
  const config = opts.config ?? loadLlmConfig(env);
  const metrics = new InMemoryCostSink({ maxEvents: opts.metricsMaxEvents });

  const backendSink = buildCostSink(env);
  const sinks: CostSink[] =
    backendSink instanceof InMemoryCostSink ? [metrics] : [metrics, backendSink];
  const sink = new MultiCostSink(sinks);

  // Local is the default and needs no API key.
  if (config.embedding.provider === 'local') {
    return {
      embedder: new LocalEmbedder({
        model: config.embedding.model,
        dimension: config.embedding.dimension,
        sink,
      }),
      metrics,
      configured: true,
      flush: () => sink.flush(),
    };
  }

  // Hosted (OpenRouter) path: requires a key, else degrade to zero vectors.
  if (!isLlmConfigured(config)) {
    return {
      embedder: new NoopEmbedder({ dimension: config.embedding.dimension }),
      metrics,
      configured: false,
      flush: () => sink.flush(),
    };
  }

  return {
    embedder: new OpenRouterEmbedder({ config, sink }),
    metrics,
    configured: true,
    flush: () => sink.flush(),
  };
}
