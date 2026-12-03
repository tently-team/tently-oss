import type { PrSummary, Repo } from '@/lib/types';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RepoOverviewPage from './page';

let repos: Repo[];
let prs: PrSummary[];
let canManage = true;
let proposedCount = 0;
const decisionOpts: Array<Record<string, unknown>> = [];
const findingOpts: Array<Record<string, unknown>> = [];

vi.mock('next/navigation', () => ({ useParams: () => ({ repoId: 'r1' }) }));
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
vi.mock('@/lib/scope', () => ({ useScope: () => ({ dataMode: 'live', activeRepoId: 'r1' }) }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ role: canManage ? 'owner' : 'member', can: () => canManage }),
}));
vi.mock('@/lib/queries/repos', () => ({ useRepos: () => ({ data: repos }) }));
vi.mock('@/lib/queries/decisions', () => ({
  useDecisions: (opts: Record<string, unknown>) => {
    decisionOpts.push(opts);
    return { decisions: [], isLoading: false };
  },
  useDecisionCounts: () => ({ ACTIVE: 4, PROPOSED: proposedCount }),
}));
vi.mock('@/lib/queries/findings', () => ({
  useFindings: (opts: Record<string, unknown>) => {
    findingOpts.push(opts);
    return { findings: [], isLoading: false };
  },
  useFindingCounts: () => ({ POSTED: 2, RESOLVED: 0, DISMISSED: 0 }),
}));
vi.mock('@/lib/queries/prs', () => ({
  usePrs: () => ({ prs, isLoading: false }),
  usePrCounts: () => ({ open: 1, clear: 0, all: prs.length }),
}));
vi.mock('@/components/repos/repo-power', () => ({
  useRepoIndexAction: (repo: Repo) => ({
    firstIndex: repo.indexState === 'NOT_INDEXED' && !repo.lastIndexedSha,
    pending: false,
    start: vi.fn(),
    dialogs: null,
  }),
  LastIndexed: () => null,
  DeferredNote: () => null,
}));
vi.mock('@/components/prs/pr-row', () => ({
  PrRow: ({ pr }: { pr: PrSummary }) => <div>PR #{pr.prNumber}</div>,
}));
vi.mock('@/components/decisions/decision-detail', () => ({ DecisionDetail: () => null }));
vi.mock('@/components/decisions/decision-card', () => ({ DecisionQueueRow: () => null }));
vi.mock('@/components/layout/document-title', () => ({ DocumentTitle: () => null }));
vi.mock('@/components/repos/repo-avatar', () => ({ RepoAvatar: () => null }));

const repo = (over: Partial<Repo> = {}): Repo => ({
  id: 'r1',
  name: 'web',
  fullName: 'acme/web',
  defaultBranch: 'main',
  indexState: 'READY',
  enabled: true,
  lastIndexedSha: 'abc1234',
  prMiningLimit: 100,
  reviewBranchMode: 'default_only',
  reviewBranchPatterns: [],
  reviewTriggerMode: 'on_open_and_commit',
  reviewCheckMode: 'advisory',
  reviewDependencyPrs: false,
  services: [],
  ...over,
});

const pr = (prNumber: number): PrSummary => ({
  repoId: 'r1',
  repo: 'web',
  prNumber,
  prTitle: null,
  author: null,
  headSha: 'abc',
  counts: { POSTED: 0, RESOLVED: 0, DISMISSED: 0 },
  total: 0,
  maxOpenSeverity: null,
  needsAttention: false,
  latestActivityAt: '2026-07-01T00:00:00.000Z',
});

beforeEach(() => {
  repos = [repo()];
  prs = [];
  proposedCount = 0;
  decisionOpts.length = 0;
  findingOpts.length = 0;
});

afterEach(() => {
  cleanup();
  canManage = true;
});

describe('Repo overview', () => {
  it('lists only the proposals and open findings, and links the queue instead of approving all', () => {
    proposedCount = 3;
    render(<RepoOverviewPage />);
    expect(decisionOpts.at(-1)).toEqual({ statuses: ['PROPOSED'] });
    expect(findingOpts.at(-1)).toEqual({ states: ['POSTED'] });
    expect(screen.queryByRole('button', { name: /Approve all/ })).toBeNull();
    expect(
      screen
        .getByText(/Review queue \(3\)/)
        .closest('a')
        ?.getAttribute('href'),
    ).toBe('/repos/r1/decisions?tab=queue');
  });

  it('makes each tile a link to the list behind it', () => {
    render(<RepoOverviewPage />);
    // The tile (a link), not the section heading of the same name.
    const hrefOf = (label: string) =>
      screen
        .getAllByText(label)
        .map((el) => el.closest('a')?.getAttribute('href'))
        .find(Boolean);
    expect(hrefOf('Active decisions')).toBe('/repos/r1/decisions?tab=active');
    expect(hrefOf('Awaiting review')).toBe('/repos/r1/decisions?tab=queue');
    expect(hrefOf('Open findings')).toBe('/repos/r1/findings');
    expect(hrefOf('PRs needing attention')).toBe('/repos/r1/prs');
  });

  it('shows recent pull requests', () => {
    prs = [pr(9), pr(8)];
    render(<RepoOverviewPage />);
    expect(screen.getByText('PR #9')).toBeTruthy();
    expect(screen.getByText('PR #8')).toBeTruthy();
  });

  it('empty states follow the index: indexing, never indexed, or clear', () => {
    repos = [repo({ indexState: 'INDEXING' })];
    const { unmount } = render(<RepoOverviewPage />);
    expect(screen.getByText(/Proposals mined from its docs/)).toBeTruthy();
    unmount();
    repos = [
      repo({
        indexState: 'NOT_INDEXED',
        enabled: false,
        lastIndexedSha: undefined,
      }),
    ];
    const again = render(<RepoOverviewPage />);
    expect(screen.getByText('Not indexed yet')).toBeTruthy();
    expect(screen.getAllByText('No pull requests reviewed yet').length).toBeGreaterThan(0);
    again.unmount();
    repos = [repo()];
    prs = [pr(1)];
    render(<RepoOverviewPage />);
    expect(screen.getByText('Queue clear')).toBeTruthy();
    expect(screen.getByText('No open findings')).toBeTruthy();
  });

  it('Re-index is for owners, says Retry for a failed index, and hides for an off repo', () => {
    render(<RepoOverviewPage />);
    expect(screen.getByRole('button', { name: /Re-index/ })).toBeTruthy();
    cleanup();
    repos = [repo({ indexState: 'FAILED' })];
    render(<RepoOverviewPage />);
    expect(screen.getByRole('button', { name: /Retry/ })).toBeTruthy();
    cleanup();
    repos = [repo({ enabled: false })];
    render(<RepoOverviewPage />);
    expect(screen.queryByRole('button', { name: /Re-index|Retry/ })).toBeNull();
    cleanup();
    canManage = false;
    repos = [repo()];
    render(<RepoOverviewPage />);
    expect(screen.queryByRole('button', { name: /Re-index/ })).toBeNull();
  });
});
