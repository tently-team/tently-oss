import { describe, expect, it, vi } from 'vitest';
import { prStatus } from '../../components/prs/pr-status';
import type { Finding } from '../types';

vi.mock('../api', () => ({}));
vi.mock('../auth', () => ({ useOptionalAuth: () => null }));

const { DEMO_REVIEW_RUNS, derivePrs, prNeedsAttention } = await import('./prs');

const finding = (over: Partial<Finding> = {}): Finding => ({
  id: 'f1',
  repoId: 'repo_webplat',
  repo: 'web-platform',
  prNumber: 214,
  prTitle: 'Add tenant filter',
  author: 'dependabot',
  commitSha: 'b7c1e02',
  category: 'REGRESSION',
  severity: 'HIGH',
  confidence: 0.8,
  title: 'Breaks a caller',
  body: 'body',
  location: { path: 'a.ts', line: 3 },
  impactedSymbolUids: [],
  state: 'POSTED',
  feedback: null,
  createdAt: '2026-07-11T14:00:00.000Z',
  ...over,
});

describe('derivePrs (demo)', () => {
  const findings = [
    finding(),
    finding({ id: 'f2', prNumber: 213, state: 'RESOLVED', createdAt: '2026-07-10T09:00:00.000Z' }),
  ];

  it('lists PRs reviewed clean and failed reviews alongside the ones with findings', () => {
    const prs = derivePrs(findings, {}, 'repo_webplat', DEMO_REVIEW_RUNS);
    expect(prs.map((p) => p.prNumber)).toEqual([215, 216, 214, 213]);
    const byNumber = new Map(prs.map((p) => [p.prNumber, p]));
    expect(prStatus(byNumber.get(216)!).key).toBe('clean');
    expect(byNumber.get(215)!.needsAttention).toBe(true);
    expect(prStatus(byNumber.get(215)!).key).toBe('failed');
    expect(byNumber.get(214)!.lastReview).toMatchObject({
      status: 'completed',
      headSha: 'b7c1e02',
    });
    expect(prStatus(byNumber.get(213)!).key).toBe('clear');
  });

  it('“Needs attention” is open findings or a failed review; a category filter drops run-only PRs', () => {
    const open = derivePrs(findings, { attention: 'open' }, 'all', DEMO_REVIEW_RUNS);
    expect(open.map((p) => p.prNumber)).toEqual([215, 214]);
    const clear = derivePrs(findings, { attention: 'clear' }, 'repo_webplat', DEMO_REVIEW_RUNS);
    expect(clear.map((p) => p.prNumber)).toEqual([216, 213]);
    const regressions = derivePrs(
      findings,
      { categories: ['REGRESSION'] },
      'all',
      DEMO_REVIEW_RUNS,
    );
    expect(regressions.map((p) => p.prNumber)).toEqual([214, 213]);
  });

  it('searches run-only PRs by their title or author', () => {
    const prs = derivePrs(findings, { query: 'session' }, 'all', DEMO_REVIEW_RUNS);
    expect(prs.map((p) => p.prNumber)).toEqual([215]);
  });

  it('a repo scope keeps only that repo’s runs', () => {
    const prs = derivePrs([], {}, 'ea_payments', DEMO_REVIEW_RUNS);
    expect(prs.map((p) => p.prNumber)).toEqual([433]);
  });
});

describe('prNeedsAttention', () => {
  it('open findings or a failed last review', () => {
    expect(prNeedsAttention(1, null)).toBe(true);
    expect(prNeedsAttention(0, null)).toBe(false);
    const at = '2026-07-01T00:00:00.000Z';
    const failed = { status: 'failed' as const, headSha: 'x', finishedAt: at, findingsCount: null };
    expect(prNeedsAttention(0, failed, new Date('2026-07-03T00:00:00.000Z'))).toBe(true);
    // A failure only keeps it there for a week (no merged/closed state to go by).
    expect(prNeedsAttention(0, failed, new Date('2026-07-09T00:00:00.000Z'))).toBe(false);
    expect(
      prNeedsAttention(0, {
        status: 'interrupted',
        headSha: 'x',
        finishedAt: at,
        findingsCount: null,
      }),
    ).toBe(false);
  });
});
