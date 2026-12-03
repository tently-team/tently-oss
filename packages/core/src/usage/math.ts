/**
 * Window maths and cost units for review usage. Pure.
 */
import type { ReviewRunKeySource, UsageWindow } from './schema.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The current `days`-day window ending at `now` and the one before it. The window
 * starts at a UTC day boundary so its daily series has exactly `days` buckets,
 * today included.
 */
export function usageWindows(
  days: number,
  now: Date = new Date(),
): { current: UsageWindow; previous: UsageWindow } {
  const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const from = todayStart - (days - 1) * DAY_MS;
  return {
    current: { from: new Date(from), to: now },
    previous: { from: new Date(from - days * DAY_MS), to: new Date(from) },
  };
}

/** USD → integer micro-dollars, the unit `review_runs.cost_micros` stores. */
export function usdToMicros(usd: number): bigint {
  return BigInt(Math.round(usd * 1_000_000));
}

/** Integer micro-dollars → USD. */
export function microsToUsd(micros: bigint | number): number {
  return Number(micros) / 1_000_000;
}

/** Collapse the key sources seen across a run's calls into one label. */
export function combineKeySources(
  sources: Iterable<'platform' | 'org'>,
): ReviewRunKeySource | null {
  const seen = new Set(sources);
  if (seen.size === 0) return null;
  if (seen.size > 1) return 'mixed';
  return seen.has('org') ? 'org' : 'platform';
}
