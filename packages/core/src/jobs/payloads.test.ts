import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INDEX_TIMEOUT_MS,
  JOB_NAMES,
  MAX_PR_MINING_LIMIT,
  estimateIndexTimeoutMs,
  indexJobExpireSeconds,
  indexRepoJobSchema,
  reviewPrJobSchema,
} from './payloads.js';

const org = '11111111-1111-1111-1111-111111111111';
const repo = '22222222-2222-2222-2222-222222222222';

describe('job payloads', () => {
  it('defaults prMiningLimit on index-repo', () => {
    const job = indexRepoJobSchema.parse({
      orgId: org,
      repoId: repo,
      installationId: 42,
      fullName: 'acme/api',
      defaultBranch: 'main',
    });
    expect(job.prMiningLimit).toBe(100);
  });

  it('accepts prMiningLimit up to the max and rejects above it', () => {
    const base = {
      orgId: org,
      repoId: repo,
      installationId: 42,
      fullName: 'acme/api',
      defaultBranch: 'main',
    };
    expect(
      indexRepoJobSchema.parse({ ...base, prMiningLimit: MAX_PR_MINING_LIMIT }).prMiningLimit,
    ).toBe(MAX_PR_MINING_LIMIT);
    expect(() =>
      indexRepoJobSchema.parse({ ...base, prMiningLimit: MAX_PR_MINING_LIMIT + 1 }),
    ).toThrow();
    expect(() => indexRepoJobSchema.parse({ ...base, prMiningLimit: 0 })).toThrow();
  });

  it('rejects a review-pr payload missing the head sha', () => {
    expect(() =>
      reviewPrJobSchema.parse({
        orgId: org,
        repoId: repo,
        installationId: 42,
        fullName: 'acme/api',
        prNumber: 7,
        baseRef: 'main',
      }),
    ).toThrow();
  });

  it('exposes stable queue names', () => {
    expect(JOB_NAMES.indexRepo).toBe('index-repo');
    expect(JOB_NAMES.reviewPr).toBe('review-pr');
    expect(JOB_NAMES.extractDecisions).toBe('extract-decisions');
  });
});

describe('index timeout estimation', () => {
  it('keeps the default budget for small mines and scales for large ones', () => {
    expect(estimateIndexTimeoutMs(1)).toBe(DEFAULT_INDEX_TIMEOUT_MS);
    expect(estimateIndexTimeoutMs(100)).toBe(DEFAULT_INDEX_TIMEOUT_MS);
    expect(estimateIndexTimeoutMs(1000)).toBeGreaterThan(DEFAULT_INDEX_TIMEOUT_MS);
    // Monotonic in the PR count.
    expect(estimateIndexTimeoutMs(1000)).toBeGreaterThan(estimateIndexTimeoutMs(500));
  });

  it('derives a pg-boss expiration cap that exceeds the handler budget', () => {
    for (const limit of [1, 100, 500, 1000]) {
      // Strictly greater — the margin guarantees pg-boss never expires the job
      // before the handler's own timeout fires.
      expect(indexJobExpireSeconds(limit) * 1000).toBeGreaterThan(estimateIndexTimeoutMs(limit));
    }
  });
});
