import type { Finding, PrSummary } from '@/lib/types';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PrDetailPage from './page';

let detail: { summary: PrSummary; findings: Finding[] } | null;

vi.mock('next/navigation', () => ({ useParams: () => ({ repoId: 'r1', prNumber: '7' }) }));
vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    className,
  }: { href: string; children: ReactNode; className?: string }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));
vi.mock('@/lib/scope', () => ({ useScope: () => ({ dataMode: 'live' }) }));
vi.mock('@/lib/queries/repos', () => ({
  useRepos: () => ({ data: [{ id: 'r1', fullName: 'acme/web' }] }),
}));
vi.mock('@/lib/queries/decisions', () => ({ useRepoActiveDecisions: () => [] }));
vi.mock('@/lib/queries/prs', () => ({
  usePr: () => ({ data: detail, isLoading: false, isError: false, error: null }),
  usePrDiff: () => ({ data: { files: [], truncated: false }, isLoading: false, isError: false }),
}));
vi.mock('@/components/prs/decisions-in-scope', () => ({ DecisionsInScope: () => null }));
vi.mock('@/components/decisions/decision-detail', () => ({ DecisionDetail: () => null }));
vi.mock('@/components/findings/finding-detail', () => ({ FindingDetail: () => null }));
vi.mock('@/components/layout/document-title', () => ({ DocumentTitle: () => null }));
vi.mock('@/components/connect/copy-block', () => ({
  CopyButton: ({ value, label }: { value: string; label: string }) => (
    <button type="button" aria-label={label} data-value={value} />
  ),
}));

const summary = (over: Partial<PrSummary> = {}): PrSummary => ({
  repoId: 'r1',
  repo: 'web',
  prNumber: 7,
  prTitle: 'Move sessions to the edge',
  author: 'bob',
  headSha: '0be55d3c1f',
  counts: { POSTED: 0, RESOLVED: 0, DISMISSED: 0 },
  total: 0,
  maxOpenSeverity: null,
  needsAttention: false,
  latestActivityAt: '2026-07-01T00:00:00.000Z',
  lastReview: {
    status: 'completed',
    headSha: '0be55d3c1f',
    finishedAt: '2026-07-01T00:00:00.000Z',
    findingsCount: 0,
  },
  ...over,
});

afterEach(cleanup);

describe('PR page', () => {
  it('a PR reviewed clean reads back (no 404) and says so, at its short sha', () => {
    detail = { summary: summary(), findings: [] };
    render(<PrDetailPage />);
    expect(screen.queryByText('Pull request not found')).toBeNull();
    expect(screen.getByText(/Last reviewed/).textContent).toMatch(/at 0be55d3 · Clean/);
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Findings' }));
    expect(screen.getByText('Reviewed clean at 0be55d3')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open on GitHub/ }).getAttribute('href')).toBe(
      'https://github.com/acme/web/pull/7',
    );
  });

  it('a failed review says so and how to retry, with the command to copy', () => {
    detail = {
      summary: summary({
        needsAttention: true,
        lastReview: {
          status: 'failed',
          headSha: '0be55d3c1f',
          finishedAt: '2026-07-01T00:00:00.000Z',
          findingsCount: null,
        },
      }),
      findings: [],
    };
    render(<PrDetailPage />);
    expect(screen.getByText('The last review failed.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy “@tently review”' })).toBeTruthy();
    expect(screen.getByText(/Last reviewed/).textContent).toContain('Review failed');
  });

  it('only a PR Tently never reviewed is not found', () => {
    detail = null;
    render(<PrDetailPage />);
    expect(screen.getByText('Pull request not found')).toBeTruthy();
  });
});
