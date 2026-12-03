import { TooltipProvider } from '@/components/ui/tooltip';
import { DECISIONS_PAGE } from '@/lib/decisions';
import type { Decision, DecisionStatus } from '@/lib/types';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Decisions page's queue behavior — the parts that bit people: a search
 * must never throw you off the review queue, and the page only moves on to
 * Active when curation (not a search) empties it.
 */

let search = new URLSearchParams('tab=queue');
const replace = vi.fn((url: string) => {
  search = new URLSearchParams(url.split('?')[1] ?? '');
});
const push = vi.fn((url: string) => {
  search = new URLSearchParams(url.split('?')[1] ?? '');
});
vi.mock('next/navigation', () => ({
  useParams: () => ({ repoId: 'r1' }),
  usePathname: () => '/repos/r1/decisions',
  useRouter: () => ({ replace, push }),
  useSearchParams: () => search,
}));

let mutating = 0;
type CacheListener = (event: {
  type: string;
  mutation?: { options: { mutationKey?: unknown[] } };
}) => void;
let cacheListener: CacheListener | null = null;
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useIsMutating: () => mutating,
  useQueryClient: () => ({
    getMutationCache: () => ({
      subscribe: (fn: CacheListener) => {
        cacheListener = fn;
        return () => {};
      },
    }),
  }),
}));
/** A curation write starts (the mutation cache's `added` event). */
const startCuration = () =>
  act(() =>
    cacheListener?.({
      type: 'added',
      mutation: { options: { mutationKey: ['decision-curation'] } },
    }),
  );

const ZERO: Record<DecisionStatus, number> = {
  ACTIVE: 0,
  PROPOSED: 0,
  SUPERSEDED: 0,
  REJECTED: 0,
  ARCHIVED: 0,
};
let rows: Decision[] = [];
let counts = { ...ZERO };
let countsFetching = false;
const curateMany = vi.fn().mockResolvedValue({ ok: 1, failed: 0 });

vi.mock('@/lib/queries/decisions', () => ({
  DECISION_CURATION_KEY: ['decision-curation'],
  useDecisions: (opts?: { statuses?: DecisionStatus[] }) => ({
    decisions: opts?.statuses ? rows.filter((d) => opts.statuses?.includes(d.status)) : rows,
    isLoading: false,
    isFetching: false,
    isPlaceholderData: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    hasMore: false,
    isLoadingMore: false,
    loadMore: vi.fn(),
  }),
  useDecisionCountsQuery: () => ({
    counts,
    isFetching: countsFetching,
    isPlaceholderData: false,
  }),
  useDecision: () => ({ data: undefined, isError: false }),
  useCurateDecision: () => ({
    approve: vi.fn(),
    reject: vi.fn(),
    curateMany,
  }),
}));
vi.mock('@/lib/queries/repos', () => ({ useRepoServices: () => [] }));
vi.mock('@/lib/permissions', () => ({
  Can: ({ children }: { children: React.ReactNode }) => children,
  usePermissions: () => ({ can: () => true }),
}));
// Heavier children with their own tests.
vi.mock('@/components/decisions/decision-detail', () => ({ DecisionDetail: () => null }));
vi.mock('@/components/decisions/create-decision-dialog', () => ({
  CreateDecisionDialog: () => null,
}));
vi.mock('@/components/decisions/import-decisions-dialog', () => ({
  ImportDecisionsDialog: () => null,
}));
vi.mock('@/components/decisions/export-menu', () => ({ ExportMenu: () => null }));
vi.mock('@/components/layout/page-header', () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ actions }: { actions: React.ReactNode }) => <div>{actions}</div>,
}));
vi.mock('@/components/layout/document-title', () => ({ DocumentTitle: () => null }));

const { DecisionsPage } = await import('./decisions-view');

function decision(id: string, over: Partial<Decision> = {}): Decision {
  return {
    id,
    repoId: 'r1',
    repo: 'app',
    title: `Rule ${id}`,
    rationale: '',
    tier: 'MINED',
    status: 'PROPOSED',
    enforcement: 'BLOCKING',
    scope: { includePaths: [], excludePaths: [], modules: [] },
    exemplars: [],
    provenance: [],
    signals: { confidence: 0.5, reinforcement: 0, halfLifeDays: 180, acceptRate: null },
    version: 1,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    ...over,
  };
}

const page = () => (
  <TooltipProvider>
    <DecisionsPage page={DECISIONS_PAGE} />
  </TooltipProvider>
);

beforeEach(() => {
  search = new URLSearchParams('tab=queue');
  rows = [decision('a'), decision('b')];
  counts = { ...ZERO, PROPOSED: 2, ACTIVE: 3 };
  countsFetching = false;
  mutating = 0;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const movedToActive = () =>
  [...replace.mock.calls, ...push.mock.calls].some(([url]) => url.includes('tab=active'));

describe('Decisions review queue', () => {
  it('a search that matches nothing stays on the queue', () => {
    const { rerender } = render(page());
    vi.useFakeTimers();
    fireEvent.change(screen.getByLabelText('Search decisions'), { target: { value: 'zzz' } });
    act(() => vi.advanceTimersByTime(300));
    vi.useRealTimers();
    // The searched set is empty, so the queue count reads 0.
    rows = [];
    counts = { ...ZERO, ACTIVE: 3 };
    rerender(page());
    expect(movedToActive()).toBe(false);
    expect(screen.getByText('No matches')).toBeTruthy();
  });

  it('moves on to Active once curation empties the queue, after the writes settle', () => {
    const { rerender } = render(page());
    // Approving the last proposals: in flight, the queue is already empty…
    startCuration();
    mutating = 1;
    rows = [];
    counts = { ...ZERO, ACTIVE: 5 };
    rerender(page());
    expect(movedToActive()).toBe(false);
    // …and once they settle (and the counts are fresh), the page moves on.
    mutating = 0;
    rerender(page());
    expect(movedToActive()).toBe(true);
  });

  it('moves on even when a write starts and settles within one render (demo)', () => {
    const { rerender } = render(page());
    startCuration();
    rows = [];
    counts = { ...ZERO, ACTIVE: 5 };
    rerender(page());
    expect(movedToActive()).toBe(true);
  });

  it('waits for fresh counts before moving on', () => {
    const { rerender } = render(page());
    startCuration();
    mutating = 1;
    rerender(page());
    mutating = 0;
    rows = [];
    counts = { ...ZERO, ACTIVE: 5 };
    countsFetching = true;
    rerender(page());
    expect(movedToActive()).toBe(false);
    countsFetching = false;
    rerender(page());
    expect(movedToActive()).toBe(true);
  });

  it('bulk-approves the selected rows', () => {
    render(page());
    fireEvent.click(screen.getByLabelText('Select “Rule a”'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve 1' }));
    expect(curateMany).toHaveBeenCalledWith('approve', [rows[0]]);
  });

  it('shows confidence and the whole-repository scope on each queue row', () => {
    render(page());
    expect(screen.getAllByText('Whole repository')).toHaveLength(2);
    expect(screen.getAllByText('50%')).toHaveLength(2);
  });
});
