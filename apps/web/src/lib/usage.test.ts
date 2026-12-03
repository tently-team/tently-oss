import { describe, expect, it } from 'vitest';
import {
  costPerReview,
  demoUsage,
  formatDay,
  formatDuration,
  formatUsd,
  periodDelta,
  reviewsPerPr,
  spendSeries,
} from './usage';

describe('formatting', () => {
  it('formats durations at the right grain', () => {
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(45_000)).toBe('45s');
    expect(formatDuration(220_000)).toBe('3m 40s');
    expect(formatDuration(3_900_000)).toBe('1h 05m');
  });

  it('shows sub-dollar review costs to the tenth of a cent', () => {
    expect(formatUsd(null)).toBe('—');
    expect(formatUsd(0)).toBe('$0');
    expect(formatUsd(0.0423)).toBe('$0.042');
    expect(formatUsd(1234.5)).toBe('$1,234.50');
  });

  it('labels UTC days without drifting across time zones', () => {
    expect(formatDay('2026-10-11')).toBe('Oct 11');
  });
});

describe('derived numbers', () => {
  it('period delta is null only when both windows are empty', () => {
    expect(periodDelta(0, 0)).toBeNull();
    expect(periodDelta(5, 0)).toBe(5);
    expect(periodDelta(3, 8)).toBe(-5);
  });

  it('reviews per PR, one decimal', () => {
    expect(reviewsPerPr({ reviews: 0, prsReviewed: 0 })).toBeNull();
    expect(reviewsPerPr({ reviews: 7, prsReviewed: 3 })).toBe(2.3);
  });
});

describe('spend', () => {
  const day = (date: string, reviews: number, failed: number, costUsd: number) => ({
    date,
    reviews,
    failed,
    issues: 0,
    highSeverityIssues: 0,
    costUsd,
  });

  it('per-review cost divides by completed reviews, with gaps on idle days', () => {
    // 4 completed + 1 failed: the failure is neither in the cost nor the divisor.
    const daily = [day('2026-10-10', 4, 1, 0.2), day('2026-10-11', 0, 1, 0)];
    expect(spendSeries(daily, 'total').map((p) => p.value)).toEqual([0.2, 0]);
    expect(spendSeries(daily, 'perReview').map((p) => p.value)).toEqual([0.05, null]);
  });

  it('window cost per review, or null when hidden or idle', () => {
    const totals = {
      prsReviewed: 2,
      reviews: 3,
      failedReviews: 1,
      issues: 0,
      highSeverityIssues: 0,
      medianTimeToReviewMs: null,
      p90TimeToReviewMs: null,
      medianCostPerPrUsd: null,
      p90CostPerPrUsd: null,
      totalCostUsd: 0.2,
    };
    // 3 completed reviews for $0.20; the failed one doesn't dilute the average.
    expect(costPerReview(totals)).toBeCloseTo(0.2 / 3, 9);
    expect(costPerReview({ ...totals, totalCostUsd: null })).toBeNull();
    expect(costPerReview({ ...totals, reviews: 0 })).toBeNull();
  });
});

describe('demoUsage', () => {
  const repos = [
    { id: 'r1', fullName: 'acme/web' },
    { id: 'r2', fullName: 'acme/api' },
  ];
  const now = new Date('2026-10-11T12:00:00Z');

  it('has one day per window day, ending today, and consistent totals', () => {
    const { summary, prs } = demoUsage(repos, 30, { costVisible: true, now });
    expect(summary.daily).toHaveLength(30);
    expect(summary.daily.at(-1)?.date).toBe('2026-10-11');
    expect(summary.current.reviews).toBe(summary.daily.reduce((n, d) => n + d.reviews, 0));
    expect(summary.current.prsReviewed).toBe(prs.length);
    expect(summary.byRepo.reduce((n, r) => n + r.reviews, 0)).toBe(summary.current.reviews);
  });

  it('a repo filter narrows to that repo, and repos add up to the workspace', () => {
    const all = demoUsage(repos, 30, { costVisible: true, now });
    const web = demoUsage(repos, 30, { costVisible: true, now, repoId: 'r1' });
    const api = demoUsage(repos, 30, { costVisible: true, now, repoId: 'r2' });
    expect(web.prs.every((p) => p.repoId === 'r1')).toBe(true);
    expect(web.summary.repoId).toBe('r1');
    expect(web.summary.byRepo).toEqual([]);
    expect(web.summary.current.reviews + api.summary.current.reviews).toBe(
      all.summary.current.reviews,
    );
  });

  it('is stable across renders and hides cost when asked', () => {
    const a = demoUsage(repos, 7, { costVisible: false, now });
    const b = demoUsage(repos, 7, { costVisible: false, now });
    expect(a).toEqual(b);
    expect(a.summary.current.totalCostUsd).toBeNull();
    expect(a.prs.every((p) => p.costUsd === null)).toBe(true);
  });
});
