import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_PRICE, computeCostUsd, priceForModel } from './pricing.js';

describe('priceForModel', () => {
  it('returns the Haiku price for the classification slug', () => {
    const p = priceForModel('anthropic/claude-haiku-4.5');
    expect(p.inputPerMillion).toBe(1.0);
    expect(p.outputPerMillion).toBe(5.0);
  });

  it('prices the Sonnet 5.5 judge at its OpenRouter list rate, not the fallback', () => {
    // The vite#1 review at medium effort: 7,437 fresh + 12,328 cached in, 912 out.
    // $2/M input, $0.10/M cache read, $10/M output = $0.0252.
    const cost = computeCostUsd(
      { inputTokens: 7_437, outputTokens: 912, cachedInputTokens: 12_328 },
      'anthropic/claude-sonnet-5.5',
    );
    expect(cost).toBeCloseTo(0.0252, 4);
    expect(priceForModel('anthropic/claude-sonnet-5.5')).not.toBe(DEFAULT_MODEL_PRICE);
  });

  it('falls back to a default price for an unknown slug (never silently zero)', () => {
    expect(priceForModel('some/unknown-model')).toBe(DEFAULT_MODEL_PRICE);
  });
});

describe('computeCostUsd', () => {
  it('prices input and output tokens per the Haiku table', () => {
    // 1M input @ $1 + 1M output @ $5 = $6
    const cost = computeCostUsd(
      { inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0 },
      'anthropic/claude-haiku-4.5',
    );
    expect(cost).toBeCloseTo(6.0, 6);
  });

  it('bills cached input tokens at the reduced cache-read rate', () => {
    // 1M cached input @ $1 * 0.1 = $0.10
    const cost = computeCostUsd(
      { inputTokens: 0, outputTokens: 0, cachedInputTokens: 1_000_000 },
      'anthropic/claude-haiku-4.5',
    );
    expect(cost).toBeCloseTo(0.1, 6);
  });

  it('sums input, cached, and output costs for the Sonnet judge tier', () => {
    // 500k input @ $3 = $1.50; 100k cached @ $3*0.1 = $0.03; 200k output @ $15 = $3.00
    const cost = computeCostUsd(
      { inputTokens: 500_000, outputTokens: 200_000, cachedInputTokens: 100_000 },
      'anthropic/claude-sonnet-4.5',
    );
    expect(cost).toBeCloseTo(1.5 + 0.03 + 3.0, 6);
  });

  it('bills a Haiku 5.5 call at the long-prompt rate once its whole prompt reaches 100K', () => {
    // 60k fresh + 39,999 cached = 99,999 prompt tokens: $0.10/M, cache $0.01/M, out $0.50/M.
    const short = computeCostUsd(
      { inputTokens: 60_000, outputTokens: 10_000, cachedInputTokens: 39_999 },
      'anthropic/claude-haiku-5.5',
    );
    expect(short).toBeCloseTo(0.006 + 0.0004 + 0.005, 6);
    // One more cached token crosses the line: $0.50/M, cache $0.05/M, out $2.50/M.
    const long = computeCostUsd(
      { inputTokens: 60_000, outputTokens: 10_000, cachedInputTokens: 40_000 },
      'anthropic/claude-haiku-5.5',
    );
    expect(long).toBeCloseTo(0.03 + 0.002 + 0.025, 6);
  });

  it('bills cache-write tokens at a 1.25x premium over input', () => {
    // Haiku 4.5: $1/M input. 100k uncached of which 80k wrote the cache.
    const cost = computeCostUsd(
      { inputTokens: 100_000, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 80_000 },
      'anthropic/claude-haiku-4.5',
    );
    expect(cost).toBeCloseTo(0.1 + 0.08 * 0.25, 6);
    // Writes can never exceed the uncached input they belong to.
    const clamped = computeCostUsd(
      { inputTokens: 1_000, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 5_000 },
      'anthropic/claude-haiku-4.5',
    );
    expect(clamped).toBeCloseTo(0.001 * 1.25, 9);
  });
});
