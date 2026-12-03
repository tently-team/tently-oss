import type { Finding, PrDiffFile, PrSummary } from '@/lib/types';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiffView } from './diff-view';
import { PrRow } from './pr-row';
import { prStatus } from './pr-status';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

afterEach(cleanup);

const finding = (over: Partial<Finding> = {}): Finding => ({
  id: 'f1',
  repoId: 'r1',
  repo: 'web',
  prNumber: 7,
  prTitle: 'Refactor',
  author: 'alice',
  commitSha: 'abc1234',
  category: 'REGRESSION',
  severity: 'HIGH',
  confidence: 0.8,
  title: 'Breaks a caller',
  body: 'body',
  location: { path: 'src/a.ts', line: 2 },
  impactedSymbolUids: [],
  state: 'POSTED',
  feedback: null,
  createdAt: '2026-07-01T00:00:00.000Z',
  ...over,
});

const file: PrDiffFile = {
  path: 'src/a.ts',
  status: 'modified',
  additions: 1,
  deletions: 1,
  patch: '@@ -1,2 +1,2 @@\n line one\n-old\n+new',
  previousPath: null,
};

const pr = (over: Partial<PrSummary> = {}): PrSummary => ({
  repoId: 'r1',
  repo: 'web',
  prNumber: 7,
  prTitle: 'Refactor',
  author: 'alice',
  headSha: 'abc1234def',
  counts: { POSTED: 0, RESOLVED: 0, DISMISSED: 0 },
  total: 0,
  maxOpenSeverity: null,
  needsAttention: false,
  latestActivityAt: '2026-07-01T00:00:00.000Z',
  lastReview: {
    status: 'completed',
    headSha: 'abc1234def',
    finishedAt: '2026-07-01T00:00:00.000Z',
    findingsCount: 0,
  },
  ...over,
});

describe('DiffView', () => {
  const props = {
    decisionsById: new Map(),
    onSelectDecision: () => {},
    onSelectFinding: () => {},
  };

  it('a file toggle says whether it is open, and links the file on GitHub', () => {
    render(
      <DiffView
        {...props}
        files={[file]}
        findings={[]}
        truncated={false}
        fileUrl={(path) => `https://github.com/acme/web/blob/abc1234/${path}`}
      />,
    );
    const toggle = screen.getByRole('button', { name: /src\/a\.ts/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('link', { name: 'Open src/a.ts on GitHub' }).getAttribute('href')).toBe(
      'https://github.com/acme/web/blob/abc1234/src/a.ts',
    );
  });

  it('a resolved or dismissed inline finding says so', () => {
    render(
      <DiffView
        {...props}
        files={[file]}
        findings={[finding({ state: 'RESOLVED' }), finding({ id: 'f2', state: 'DISMISSED' })]}
        truncated={false}
      />,
    );
    expect(screen.getByText(/· Resolved/)).toBeTruthy();
    expect(screen.getByText(/· Dismissed/)).toBeTruthy();
  });

  it('the truncation note says the real limit', () => {
    render(<DiffView {...props} files={[file]} findings={[]} truncated maxFiles={300} />);
    expect(screen.getByText(/showing the first 300 files/)).toBeTruthy();
  });
});

describe('PrRow', () => {
  it('a clean review and a failed one read as such', () => {
    render(<PrRow pr={pr()} />);
    expect(screen.getAllByText('Reviewed clean').length).toBeGreaterThan(0);
    cleanup();
    render(
      <PrRow
        pr={pr({
          needsAttention: true,
          lastReview: {
            status: 'failed',
            headSha: 'abc1234def',
            finishedAt: '2026-07-01T00:00:00.000Z',
            findingsCount: null,
          },
        })}
      />,
    );
    expect(screen.getAllByText('Review failed').length).toBeGreaterThan(0);
  });

  it('reads the finding tallies out in words, with a short sha', () => {
    render(
      <PrRow
        pr={pr({
          counts: { POSTED: 2, RESOLVED: 1, DISMISSED: 0 },
          total: 3,
          maxOpenSeverity: 'HIGH',
          needsAttention: true,
        })}
      />,
    );
    expect(screen.getByText('2 open')).toBeTruthy();
    expect(screen.getByText('1 resolved')).toBeTruthy();
    expect(screen.getByText('abc1234').getAttribute('title')).toBe('abc1234def');
  });
});

describe('prStatus', () => {
  it('open findings win over a clean-looking last review; interrupted is not failed', () => {
    expect(prStatus(pr({ counts: { POSTED: 1, RESOLVED: 0, DISMISSED: 0 }, total: 1 })).key).toBe(
      'open',
    );
    expect(
      prStatus(
        pr({
          lastReview: {
            status: 'interrupted',
            headSha: 'x',
            finishedAt: '2026-07-01T00:00:00.000Z',
            findingsCount: null,
          },
        }),
      ).key,
    ).toBe('interrupted');
    expect(prStatus(pr({ total: 2, counts: { POSTED: 0, RESOLVED: 2, DISMISSED: 0 } })).key).toBe(
      'clear',
    );
  });
});
