/**
 * Model price tables and cost computation. Pure and I/O-free so cost math is
 * unit-testable and identical between production and the benchmark harness.
 *
 * Prices are USD per 1M tokens. Cached input tokens are billed at a fraction of
 * the input rate (prompt-cache reads), set per model from OpenRouter's listed
 * cache-read price (0.1x for most; Sonnet 5.5 lists 0.05x). Update these when provider pricing changes — they are
 * the single source of truth for the COGS metric.
 */
import type { TokenUsage } from './types.js';

export interface ModelPrice {
  /** USD per 1M input tokens. */
  inputPerMillion: number;
  /** USD per 1M output tokens. */
  outputPerMillion: number;
  /** Multiplier applied to the input rate for cache-read tokens. */
  cachedInputMultiplier: number;
  /**
   * Multiplier applied to the input rate for cache-write tokens. Anthropic bills
   * a 5-minute cache write at 1.25x input (the breakpoints we place are ephemeral,
   * i.e. 5-minute). Defaults to {@link DEFAULT_CACHE_WRITE_MULTIPLIER}.
   */
  cacheWriteMultiplier?: number;
  /**
   * Higher rates for a long prompt: when a call's whole prompt (uncached plus
   * cached) reaches `minPromptTokens`, every token of that call is billed at
   * these rates instead. The cache-read multiplier stays the same.
   */
  longPrompt?: { minPromptTokens: number; inputPerMillion: number; outputPerMillion: number };
}

/**
 * Price table keyed by provider model slug. OpenRouter passes Anthropic pricing
 * through, so these match Anthropic's list prices for the Claude models we use.
 */
export const MODEL_PRICES: Record<string, ModelPrice> = {
  'anthropic/claude-haiku-4.5': {
    inputPerMillion: 1.0,
    outputPerMillion: 5.0,
    cachedInputMultiplier: 0.1,
  },
  'anthropic/claude-haiku-5.5': {
    inputPerMillion: 0.1,
    outputPerMillion: 0.5,
    cachedInputMultiplier: 0.1,
    longPrompt: { minPromptTokens: 100_000, inputPerMillion: 0.5, outputPerMillion: 2.5 },
  },
  'anthropic/claude-sonnet-4.5': {
    inputPerMillion: 3.0,
    outputPerMillion: 15.0,
    cachedInputMultiplier: 0.1,
  },
  'anthropic/claude-sonnet-5': {
    inputPerMillion: 2.0,
    outputPerMillion: 10.0,
    cachedInputMultiplier: 0.1,
  },
  'anthropic/claude-sonnet-5.5': {
    inputPerMillion: 2.0,
    outputPerMillion: 10.0,
    cachedInputMultiplier: 0.05,
  },
};

/** Anthropic's 5-minute prompt-cache write premium over the input rate. */
export const DEFAULT_CACHE_WRITE_MULTIPLIER = 1.25;

/** Fallback price for an unknown slug so cost is never silently zero. */
export const DEFAULT_MODEL_PRICE: ModelPrice = {
  inputPerMillion: 3.0,
  outputPerMillion: 15.0,
  cachedInputMultiplier: 0.1,
};

export function priceForModel(model: string): ModelPrice {
  return MODEL_PRICES[model] ?? DEFAULT_MODEL_PRICE;
}

/**
 * Estimate the USD cost of a call at list price. `cachedInputTokens` are billed
 * at the reduced cache-read rate and are counted separately from `inputTokens`
 * (the uncached remainder); `cacheWriteTokens`, a subset of `inputTokens`, pay
 * the cache-write premium on top. Only a fallback: when the provider reports
 * what it billed (OpenRouter's `usage.cost`), that figure is used instead.
 */
export function computeCostUsd(usage: TokenUsage, model: string): number {
  const listed = priceForModel(model);
  const long = listed.longPrompt;
  const price =
    long && usage.inputTokens + usage.cachedInputTokens >= long.minPromptTokens
      ? { ...listed, ...long }
      : listed;
  const inputCost = (usage.inputTokens / 1_000_000) * price.inputPerMillion;
  const cachedCost =
    (usage.cachedInputTokens / 1_000_000) * price.inputPerMillion * price.cachedInputMultiplier;
  const outputCost = (usage.outputTokens / 1_000_000) * price.outputPerMillion;
  const writeTokens = Math.min(usage.cacheWriteTokens ?? 0, usage.inputTokens);
  const writePremium =
    (writeTokens / 1_000_000) *
    price.inputPerMillion *
    ((price.cacheWriteMultiplier ?? DEFAULT_CACHE_WRITE_MULTIPLIER) - 1);
  return inputCost + cachedCost + outputCost + writePremium;
}
