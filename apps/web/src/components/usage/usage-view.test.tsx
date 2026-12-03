import type { UsageSummary, UsageTotals } from '@/lib/usage';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UsageView } from './usage-view';

let summary: UsageSummary;

vi.mock('@/lib/queries/usage', () => ({
  useUsage: () => ({ data: summary, isError: false, isPlaceholderData: false }),
  useUsagePrs: () => ({ isPending: false, data: { pages: [{ items: [] }] } }),
}));
vi.mock('./usage-charts', () => ({
  CostChart: () => null,
  IssuesChart: () => null,
  ReviewsChart: () => null,
}));

const totals = (over: Partial<UsageTotals> = {}): UsageTotals => ({
  prsReviewed: 1_204,
  reviews: 2_410,
  failedReviews: 0,
  issues: 3_100,
  highSeverityIssues: 1_002,
  medianTimeToReviewMs: 200_000,
  p90TimeToReviewMs: 300_000,
  medianCostPerPrUsd: 0.05,
  p90CostPerPrUsd: 0.08,
  totalCostUsd: 60,
  ...over,
});

function usage(current: UsageTotals, costVisible = true): UsageSummary {
  return {
    windowDays: 30,
    repoId: null,
    from: '2026-09-18',
    to: '2026-10-18T00:00:00.000Z',
    costVisible,
    current,
    previous: totals(),
    daily: [],
    byRepo: [],
  };
}

afterEach(cleanup);

describe('UsageView', () => {
  it('names the window, says Findings, formats numbers', () => {
    summary = usage(totals());
    render(<UsageView description="" />);
    expect(screen.getByText('PRs reviewed, last 30 days')).toBeTruthy();
    expect(screen.getByText('1,204')).toBeTruthy();
    expect(screen.getByText('Findings')).toBeTruthy();
    expect(screen.getByText('3,100')).toBeTruthy();
    expect(screen.getByText('1,002 high or critical')).toBeTruthy();
    expect(screen.queryByText(/Issues/)).toBeNull();
  });

  it('has no allowance, limit, plan or referral', () => {
    summary = usage(totals());
    render(<UsageView description="" />);
    expect(
      screen.queryByText(/billing period|allowance|limit|plan|upgrade|refer|skipped/i),
    ).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('labels cost as an estimate at list prices', () => {
    summary = usage(totals());
    render(<UsageView description="" />);
    expect(screen.getByText('Est. cost per PR')).toBeTruthy();
    expect(screen.getByText('median · estimated')).toBeTruthy();
    expect(screen.getByText(/estimated at list prices/)).toBeTruthy();
  });

  it('hides cost when the server does', () => {
    summary = usage(totals({ medianCostPerPrUsd: null, totalCostUsd: null }), false);
    render(<UsageView description="" />);
    expect(screen.queryByText('Est. cost per PR')).toBeNull();
  });

  it('is empty with no reviews at all', () => {
    summary = usage(totals({ reviews: 0, prsReviewed: 0, issues: 0 }));
    render(<UsageView description="" />);
    expect(screen.getByText('No reviews in the last 30 days')).toBeTruthy();
  });
});
