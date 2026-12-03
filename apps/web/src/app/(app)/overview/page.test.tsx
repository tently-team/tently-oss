import type { ApiKeySummary, FindingOutcomes } from '@/lib/api';
import type { Decision, Finding, Repo, Role } from '@/lib/types';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OverviewPage from './page';

let role: Role;
let repos: Repo[];
let proposals: Decision[];
let proposedCount: number;
let findings: Finding[];
let outcomes: FindingOutcomes | undefined;
let keys: ApiKeySummary[];
const useDecisions = vi.fn();

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ session: { orgId: 'org-1' } }) }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ role, can: (c: string) => role === 'owner' || c === 'keys.create' }),
}));
vi.mock('@/lib/queries/mode', () => ({ useDataMode: () => 'live' }));
vi.mock('@/lib/queries/repos', () => ({
  useRepos: () => ({ data: repos, isSuccess: true }),
  useReindexRepo: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@/lib/queries/decisions', () => ({
  useDecisions: (opts: unknown) => {
    useDecisions(opts);
    return { decisions: proposals, isLoading: false };
  },
  useDecisionCounts: () => ({
    ACTIVE: 12,
    PROPOSED: proposedCount,
    SUPERSEDED: 0,
    REJECTED: 0,
    ARCHIVED: 0,
  }),
}));
vi.mock('@/lib/queries/findings', () => ({
  useFindings: () => ({ findings, isLoading: false }),
  useFindingCounts: () => ({ POSTED: findings.length, RESOLVED: 0, DISMISSED: 0 }),
}));
vi.mock('@/lib/queries/finding-outcomes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/queries/finding-outcomes')>()),
  useFindingOutcomes: (days?: number) => ({
    data: days ? { total: 5, resolved: 2, helpful: 1, notHelpful: 0 } : outcomes,
  }),
}));
vi.mock('@/lib/queries/usage', () => ({
  useUsage: () => ({
    data: {
      current: { reviews: 14, prsReviewed: 9, issues: 6 },
      byRepo: [{ repoId: 'web', prsReviewed: 4 }],
    },
  }),
  useUsagePrs: () => ({
    isPending: false,
    data: { pages: [{ items: [{ lastReviewedAt: new Date().toISOString() }] }] },
  }),
}));
vi.mock('@/lib/queries/api-keys', () => ({
  useApiKeys: () => ({ data: keys, isPending: false }),
}));
vi.mock('@/lib/queries/workspaces', () => ({
  useMembers: () => ({ data: [{ githubUserId: 1 }] }),
  useInvites: () => ({ data: [] }),
}));
vi.mock('@/components/decisions/decision-card', () => ({
  DecisionQueueRow: (p: { decision: Decision; showEnforcement?: boolean }) => (
    <div data-testid="queue-row">
      {p.decision.title}
      {p.showEnforcement ? ` [${p.decision.enforcement}]` : ''}
    </div>
  ),
}));
vi.mock('@/components/decisions/decision-detail', () => ({ DecisionDetail: () => null }));
vi.mock('@/components/layout/add-repo-dialog', () => ({ AddRepoDialog: () => null }));
vi.mock('@/components/repos/reindex-dialog', () => ({ ReindexDialog: () => null }));
vi.mock('@/components/repos/repo-avatar', () => ({ RepoAvatar: () => null }));
vi.mock('@/components/ui/tooltip', () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

const repo = (id: string, over: Partial<Repo> = {}): Repo => ({
  id,
  name: id,
  fullName: `acme/${id}`,
  defaultBranch: 'main',
  indexState: 'READY',
  prMiningLimit: 100,
  reviewBranchMode: 'default_only',
  reviewBranchPatterns: [],
  reviewTriggerMode: 'on_open_and_commit',
  reviewCheckMode: 'advisory',
  reviewDependencyPrs: false,
  services: [],
  enabled: true,
  lastIndexedSha: 'abc1234',
  ...over,
});

const proposal = (id: string, repoId: string, over: Partial<Decision> = {}): Decision =>
  ({
    id,
    repoId,
    repo: repoId,
    title: `Decision ${id}`,
    status: 'PROPOSED',
    enforcement: 'BLOCKING',
    ...over,
  }) as Decision;

const finding = (id: string, over: Partial<Finding> = {}): Finding =>
  ({
    id,
    repoId: 'web',
    repo: 'web',
    prNumber: 42,
    severity: 'HIGH',
    state: 'POSTED',
    title: `Finding ${id}`,
    createdAt: new Date().toISOString(),
    ...over,
  }) as Finding;

beforeEach(() => {
  role = 'owner';
  repos = [repo('web'), repo('api')];
  proposals = [];
  proposedCount = 0;
  findings = [];
  outcomes = { total: 0, resolved: 0, helpful: 0, notHelpful: 0 };
  keys = [];
  window.localStorage.clear();
  useDecisions.mockClear();
});
afterEach(cleanup);

describe('Overview', () => {
  it('asks for proposals only and lists them with their kind', () => {
    proposals = [
      proposal('a', 'web'),
      proposal('b', 'api', { enforcement: 'ADVISORY' }),
      // A row curated here: still in the cached page, no longer in the queue.
      proposal('c', 'web', { status: 'ACTIVE' }),
    ];
    proposedCount = 2;
    render(<OverviewPage />);
    expect(useDecisions).toHaveBeenCalledWith({ statuses: ['PROPOSED'] });
    const rows = screen.getAllByTestId('queue-row').map((r) => r.textContent);
    expect(rows).toEqual(['Decision a [BLOCKING]', 'Decision b [ADVISORY]']);
    expect(screen.queryByText(/more in the review queue/)).toBeNull();
  });

  it('says how many more wait and links each queue', () => {
    proposals = ['a', 'b', 'c', 'd'].map((id) => proposal(id, id === 'd' ? 'api' : 'web'));
    proposedCount = 9;
    render(<OverviewPage />);
    expect(screen.getAllByTestId('queue-row')).toHaveLength(3);
    expect(screen.getByText('+6 more in the review queue')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'web →' }).getAttribute('href')).toBe(
      '/repos/web/decisions?tab=queue',
    );
    expect(screen.getByRole('link', { name: 'api →' })).toBeTruthy();
    // The tile opens the busiest queue.
    expect(screen.getByRole('link', { name: /Awaiting review/ }).getAttribute('href')).toBe(
      '/repos/web/decisions?tab=queue',
    );
  });

  it('shows — for the accept rate until someone votes, then the server’s rate', () => {
    const { unmount } = render(<OverviewPage />);
    const tile = screen.getByRole('link', { name: /Accept rate/ });
    expect(within(tile).getByText('—')).toBeTruthy();
    expect(within(tile).getByText(/No votes yet/)).toBeTruthy();
    unmount();

    outcomes = { total: 40, resolved: 10, helpful: 3, notHelpful: 1 };
    render(<OverviewPage />);
    expect(within(screen.getByRole('link', { name: /Accept rate/ })).getByText('75%')).toBeTruthy();
  });

  it('shows each recent finding’s severity, repo and state', () => {
    findings = [
      finding('a', { state: 'RESOLVED', repo: 'api', repoId: 'api' }),
      finding('b', { severity: 'LOW' }),
    ];
    render(<OverviewPage />);
    const a = screen.getByText('Finding a').closest('a') as HTMLElement;
    expect(a.textContent).toContain('High · api · #42');
    expect(within(a).getByText('Resolved')).toBeTruthy();
    const b = screen.getByText('Finding b').closest('a') as HTMLElement;
    expect(b.textContent).toContain('Low · web · #42');
    expect(within(b).getByText('Open')).toBeTruthy();
  });

  it('shows the last 7 days and when the last review ran', () => {
    render(<OverviewPage />);
    const week = screen.getByRole('region', { name: 'Last 7 days' });
    expect(within(week).getByText('14')).toBeTruthy();
    expect(within(week).getByText('9')).toBeTruthy();
    // Findings raised (usage) and resolved (outcomes, last 7 days).
    expect(within(week).getByText('6')).toBeTruthy();
    expect(within(week).getByText('2')).toBeTruthy();
    expect(within(week).getByText(/Last review/)).toBeTruthy();
    expect(screen.getByText(/4 PRs this week/)).toBeTruthy();
  });

  it('shows the setup guide until it is dismissed, and remembers that', async () => {
    const { unmount } = render(<OverviewPage />);
    const guide = await screen.findByRole('region', { name: 'Get set up' });
    expect(
      within(guide)
        .getByRole('link', { name: /Connect/ })
        .getAttribute('href'),
    ).toBe('/connect');
    fireEvent.click(within(guide).getByRole('button', { name: 'Dismiss the setup guide' }));
    expect(screen.queryByRole('region', { name: 'Get set up' })).toBeNull();
    unmount();

    render(<OverviewPage />);
    await waitFor(() => expect(screen.getByRole('link', { name: /Awaiting review/ })).toBeTruthy());
    expect(screen.queryByRole('region', { name: 'Get set up' })).toBeNull();
  });

  it('retires the guide once every step is done', async () => {
    keys = [
      {
        id: 'k',
        name: 'laptop',
        createdAt: new Date().toISOString(),
        revokedAt: null,
        lastUsedAt: new Date().toISOString(),
        createdByLogin: 'me',
      },
    ];
    // Members > 1 would be needed for the owner's invite step; be a member instead.
    role = 'member';
    render(<OverviewPage />);
    await waitFor(() =>
      expect(window.localStorage.getItem('tently.setup-guide.org-1')).toBe('done'),
    );
    expect(screen.queryByRole('region', { name: 'Get set up' })).toBeNull();
  });

  it('on first run explains install → add → index once the guide is dismissed', async () => {
    repos = [];
    window.localStorage.setItem('tently.setup-guide.org-1', 'dismissed');
    render(<OverviewPage />);
    const body = await screen.findByText(/Install the Tently GitHub app, add a repository/);
    expect(body.textContent).not.toMatch(/indexing begins immediately/);
  });
});
