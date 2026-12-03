import { describe, expect, it } from 'vitest';
import { combineKeySources, microsToUsd, usageWindows, usdToMicros } from './math.js';
import { sandboxCostUsd } from './pricing.js';
import { usagePrListQuerySchema, usageSummaryQuerySchema } from './schema.js';

describe('usageWindows', () => {
  it('starts the current window at a UTC day boundary, today included', () => {
    const now = new Date('2026-10-11T15:30:00Z');
    const { current, previous } = usageWindows(7, now);
    expect(current.from.toISOString()).toBe('2026-10-05T00:00:00.000Z');
    expect(current.to).toBe(now);
    expect(previous.from.toISOString()).toBe('2026-09-28T00:00:00.000Z');
    expect(previous.to.toISOString()).toBe('2026-10-05T00:00:00.000Z');
  });
});

describe('micro-dollars', () => {
  it('round-trips without float drift', () => {
    expect(usdToMicros(0.123456789)).toBe(123457n);
    expect(microsToUsd(123457n)).toBeCloseTo(0.123457, 9);
    expect(usdToMicros(0)).toBe(0n);
  });
});

describe('combineKeySources', () => {
  it('labels a run by who paid for its calls', () => {
    expect(combineKeySources([])).toBeNull();
    expect(combineKeySources(['platform', 'platform'])).toBe('platform');
    expect(combineKeySources(['org'])).toBe('org');
    expect(combineKeySources(['org', 'platform'])).toBe('mixed');
  });
});

describe('usage query schemas', () => {
  it('defaults to a 30-day window and only accepts 7/30/90', () => {
    expect(usageSummaryQuerySchema.parse({}).days).toBe(30);
    expect(usageSummaryQuerySchema.parse({ days: '90' }).days).toBe(90);
    expect(usageSummaryQuerySchema.safeParse({ days: '14' }).success).toBe(false);
  });

  it('bounds the PR page size', () => {
    expect(usagePrListQuerySchema.parse({}).limit).toBe(25);
    expect(usagePrListQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
  });
});

describe('sandboxCostUsd', () => {
  it('prices vCPU and RAM seconds at E2B rates', () => {
    // Base tier, 3 minutes: 180 × (1 × 0.000014 + 2 × 0.0000045) = $0.00414.
    expect(sandboxCostUsd({ seconds: 180, cpuCount: 1, memoryMB: 2048 })).toBeCloseTo(0.00414, 8);
    // XL tier costs 4× the base per second.
    expect(sandboxCostUsd({ seconds: 1, cpuCount: 4, memoryMB: 8192 })).toBeCloseTo(0.000092, 9);
    expect(sandboxCostUsd({ seconds: -5, cpuCount: 1, memoryMB: 2048 })).toBe(0);
  });
});

describe('repo-scoped queries', () => {
  it('accept an optional repo id and reject anything but a uuid', () => {
    expect(usageSummaryQuerySchema.parse({}).repoId).toBeUndefined();
    const id = '00000000-0000-0000-0000-0000000000b1';
    expect(usagePrListQuerySchema.parse({ repoId: id }).repoId).toBe(id);
    expect(usageSummaryQuerySchema.safeParse({ repoId: 'nope' }).success).toBe(false);
  });
});
