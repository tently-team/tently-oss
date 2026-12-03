import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionPage } from '../api';
import type { Decision } from '../types';
import { qk } from './keys';

vi.mock('../api', () => ({
  listRepos: vi.fn(),
  listDecisions: vi.fn(),
  getDecisionCounts: vi.fn(),
  getDecision: vi.fn(),
  patchDecision: vi.fn(),
  curateDecisions: vi.fn(),
  DECISIONS_BULK_MAX: 2,
  deleteDecision: vi.fn(),
  listDecisionHistory: vi.fn(),
}));
vi.mock('./mode', () => ({ useDataMode: () => 'live' }));
vi.mock('../scope', () => ({ useScope: () => ({ activeRepoId: 'all' }) }));
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
}));

const api = (await import('../api')) as unknown as {
  listRepos: ReturnType<typeof vi.fn>;
  listDecisions: ReturnType<typeof vi.fn>;
  getDecisionCounts: ReturnType<typeof vi.fn>;
  patchDecision: ReturnType<typeof vi.fn>;
  curateDecisions: ReturnType<typeof vi.fn>;
  deleteDecision: ReturnType<typeof vi.fn>;
};
const { toast } = (await import('sonner')) as unknown as {
  toast: ReturnType<typeof vi.fn> & {
    success: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    warning: ReturnType<typeof vi.fn>;
  };
};
const {
  applyDecisionPatch,
  curationPatch,
  decisionMatchesQuery,
  differsOnlyInQuery,
  listHolds,
  patchDecisionPages,
  removeDecisionFromPages,
  seedDemoHistory,
  shiftCounts,
  useCurateDecision,
  useDecisionCounts,
  useDecisionCountsQuery,
  useDecisions,
  useDeleteDecision,
} = await import('./decisions');

const decision = (over: Partial<Decision> = {}): Decision => ({
  id: 'd1',
  repoId: 'r1',
  repo: 'web-platform',
  title: 'No raw SQL outside db',
  rationale: 'Repository interfaces only.',
  tier: 'MINED',
  status: 'PROPOSED',
  enforcement: 'BLOCKING',
  scope: { includePaths: ['**'], excludePaths: [], modules: [] },
  exemplars: [],
  provenance: [],
  signals: {
    confidence: 0.8,
    reinforcement: 1,
    halfLifeDays: 90,
    acceptRate: null,
  },
  version: 1,
  createdAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-01T00:00:00.000Z',
  ...over,
});

const page = (decisions: Decision[], nextCursor?: string): DecisionPage => ({
  decisions,
  nextCursor,
});

/**
 * The demo-mode mirror of `decisionFilterConds` in `@repo/db`. These cases are
 * the contract between the two — every field the server searches is searched
 * here, or demo mode disagrees with production over the same query.
 */
describe('decisionMatchesQuery', () => {
  const DOC = 'contribute/architecture/frontend-data-requests.md';
  const mined = decision({
    title: 'All outgoing HTTP requests must go through BackendSrv',
    rationale: 'BackendSrv centralizes cancellation.',
    scope: { includePaths: [], excludePaths: [], modules: [] },
    provenance: [{ kind: 'RULES_FILE', ref: DOC, label: DOC }],
  });

  it('matches title and rationale', () => {
    expect(decisionMatchesQuery(mined, 'backendsrv')).toBe(true);
    expect(decisionMatchesQuery(mined, 'cancellation')).toBe(true);
    expect(decisionMatchesQuery(mined, 'nothing here')).toBe(false);
  });

  it('matches scope include/exclude paths, ignoring leading slashes', () => {
    const scoped = decision({
      scope: { includePaths: ['src/core/**'], excludePaths: ['src/core/legacy/**'], modules: [] },
    });
    expect(decisionMatchesQuery(scoped, 'src/core')).toBe(true);
    expect(decisionMatchesQuery(scoped, '/src/core')).toBe(true);
    expect(decisionMatchesQuery(scoped, 'legacy')).toBe(true);
  });

  it('matches the provenance path a repo-wide decision shows instead of a scope', () => {
    // The reported bug: no include path, so the UI renders the source doc — and
    // pasting that exact string used to find nothing.
    expect(decisionMatchesQuery(mined, DOC)).toBe(true);
    expect(decisionMatchesQuery(mined, 'frontend-data-requests')).toBe(true);
    expect(decisionMatchesQuery(mined, '/contribute/architecture')).toBe(true);
  });

  it('matches a provenance ref with no label (the doc-import shape)', () => {
    const imported = decision({ provenance: [{ kind: 'DOC', ref: 'docs/adr/0007.md' }] });
    expect(decisionMatchesQuery(imported, 'adr/0007')).toBe(true);
  });

  it('does not match the provenance kind or JSON keys', () => {
    for (const q of ['rules_file', 'ref', 'label']) {
      expect(decisionMatchesQuery(mined, q)).toBe(false);
    }
  });

  it('treats a slash-only query as no path match', () => {
    expect(decisionMatchesQuery(mined, '/')).toBe(false);
  });
});

describe('patchDecisionPages', () => {
  it('patches the matching decision across pages and stamps updatedAt', () => {
    const data = {
      pages: [page([decision()]), page([decision({ id: 'd2' })])],
      pageParams: [undefined, 'c1'],
    };
    const next = patchDecisionPages(data, 'd2', { status: 'ACTIVE' }, '2026-07-13T00:00:00.000Z');
    expect(next?.pages[0]?.decisions[0]?.status).toBe('PROPOSED');
    expect(next?.pages[1]?.decisions[0]).toMatchObject({
      status: 'ACTIVE',
      updatedAt: '2026-07-13T00:00:00.000Z',
    });
  });

  it('is a no-op on undefined cache entries', () => {
    expect(patchDecisionPages(undefined, 'd1', {}, 'now')).toBeUndefined();
  });
});

describe('removeDecisionFromPages', () => {
  it('drops the decision from the page holding it, leaving the others intact', () => {
    const data = {
      pages: [page([decision(), decision({ id: 'd2' })]), page([decision({ id: 'd3' })])],
      pageParams: [undefined, 'c1'],
    };
    const next = removeDecisionFromPages(data, 'd2');
    expect(next?.pages[0]?.decisions.map((d) => d.id)).toEqual(['d1']);
    expect(next?.pages[1]?.decisions.map((d) => d.id)).toEqual(['d3']);
  });

  it('is a no-op on undefined cache entries', () => {
    expect(removeDecisionFromPages(undefined, 'd1')).toBeUndefined();
  });
});

describe('differsOnlyInQuery', () => {
  it('matches keys that differ only in the search text', () => {
    expect(
      differsOnlyInQuery(
        qk.decisions('live', 'r1', { statuses: ['PROPOSED'], query: 'a' }),
        qk.decisions('live', 'r1', { statuses: ['PROPOSED'], query: 'ab' }),
      ),
    ).toBe(true);
    expect(
      differsOnlyInQuery(
        qk.decisions('live', 'r1', { statuses: ['PROPOSED'] }),
        qk.decisions('live', 'r1', { statuses: ['PROPOSED'], query: 'a' }),
      ),
    ).toBe(true);
  });

  it('does not match a different tab, repo or enforcement', () => {
    expect(
      differsOnlyInQuery(
        qk.decisions('live', 'r1', { statuses: ['PROPOSED'] }),
        qk.decisions('live', 'r1', { statuses: ['ACTIVE'] }),
      ),
    ).toBe(false);
    expect(
      differsOnlyInQuery(qk.decisionCounts('live', 'r1', {}), qk.decisionCounts('live', 'r2', {})),
    ).toBe(false);
    expect(
      differsOnlyInQuery(
        qk.decisionCounts('live', 'r1', { enforcements: ['BLOCKING'] }),
        qk.decisionCounts('live', 'r1', { enforcements: ['ADVISORY'] }),
      ),
    ).toBe(false);
  });
});

describe('optimistic list + count patches', () => {
  const data = { pages: [page([decision(), decision({ id: 'd2' })])], pageParams: [undefined] };

  it('a status-filtered list drops a row that no longer matches; others patch it', () => {
    const queue = applyDecisionPatch(data, 'd1', { status: 'ACTIVE' }, 'now', {
      statuses: ['PROPOSED'],
    });
    expect(queue?.pages[0]?.decisions.map((d) => d.id)).toEqual(['d2']);
    const unfiltered = applyDecisionPatch(data, 'd1', { status: 'ACTIVE' }, 'now', {});
    expect(unfiltered?.pages[0]?.decisions[0]?.status).toBe('ACTIVE');
    // The demo store's key isn't a filter: it holds every row.
    expect(listHolds('demo-org', decision({ status: 'ARCHIVED' }))).toBe(true);
    expect(listHolds({ enforcements: ['ADVISORY'] }, decision())).toBe(false);
  });

  it('moves a decision between status buckets only where it counts', () => {
    const counts = { ACTIVE: 1, PROPOSED: 2, SUPERSEDED: 0, REJECTED: 0, ARCHIVED: 0 };
    const before = decision();
    const after = decision({ status: 'ACTIVE' });
    expect(shiftCounts(counts, {}, 'r1', before, after)).toMatchObject({ ACTIVE: 2, PROPOSED: 1 });
    // Another repo's counts, or another page's, don't move.
    expect(shiftCounts(counts, {}, 'r2', before, after)).toEqual(counts);
    expect(shiftCounts(counts, { enforcements: ['ADVISORY'] }, 'all', before, after)).toEqual(
      counts,
    );
  });

  it('plans each verb the way the server applies it', () => {
    expect(curationPatch('approve', { status: 'PROPOSED', tier: 'PROPOSED' })).toEqual({
      status: 'ACTIVE',
      tier: 'EXPLICIT',
    });
    expect(curationPatch('approve', { status: 'PROPOSED', tier: 'MINED' })).toEqual({
      status: 'ACTIVE',
    });
    expect(curationPatch('restore', { status: 'REJECTED', tier: 'PROPOSED' })).toEqual({
      status: 'PROPOSED',
    });
    expect(curationPatch('restore', { status: 'ARCHIVED', tier: 'MINED' })).toEqual({
      status: 'ACTIVE',
    });
    expect(curationPatch('restore', { status: 'ACTIVE', tier: 'MINED' })).toEqual({});
  });
});

describe('seedDemoHistory', () => {
  it('starts with how the decision entered the store', () => {
    const [created] = seedDemoHistory(decision({ tier: 'MINED' }), 'me');
    expect(created).toMatchObject({ action: 'decision.created', actor: null });
    const [manual] = seedDemoHistory(decision({ tier: 'MANUAL', status: 'ACTIVE' }), 'me');
    expect(manual?.actor?.login).toBe('me');
  });

  it('records how it left the queue, newest first', () => {
    const events = seedDemoHistory(
      decision({ status: 'REJECTED', updatedAt: '2026-07-05T00:00:00.000Z' }),
      'me',
    );
    expect(events.map((e) => e.action)).toEqual(['decision.rejected', 'decision.created']);
  });
});

describe('useDecisions / useCurateDecision (live)', () => {
  let queryClient: QueryClient;
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    api.listRepos.mockResolvedValue([
      {
        id: 'r1',
        name: 'web-platform',
        fullName: 'acme-inc/web-platform',
        defaultBranch: 'main',
        indexState: 'READY',
      },
    ]);
  });

  it('waits for repos, then pages through decisions', async () => {
    api.listDecisions.mockResolvedValueOnce(page([decision()], 'cursor-1'));
    const { result } = renderHook(() => useDecisions(), { wrapper });

    await waitFor(() => expect(result.current.decisions).toHaveLength(1));
    expect(result.current.hasMore).toBe(true);

    api.listDecisions.mockResolvedValueOnce(page([decision({ id: 'd2' })]));
    result.current.loadMore();
    await waitFor(() => expect(result.current.decisions).toHaveLength(2));
    expect(result.current.hasMore).toBe(false);
    // The second call carried the cursor from page one.
    expect(api.listDecisions.mock.calls[1]?.[1]).toMatchObject({ cursor: 'cursor-1' });
  });

  it('forwards status/enforcement/text filters to the server', async () => {
    api.listDecisions.mockResolvedValue(page([decision()]));
    renderHook(
      () => useDecisions({ statuses: ['ACTIVE'], enforcements: ['BLOCKING'], query: 'sql' }),
      { wrapper },
    );
    await waitFor(() => expect(api.listDecisions).toHaveBeenCalled());
    expect(api.listDecisions.mock.calls[0]?.[1]).toMatchObject({
      statuses: ['ACTIVE'],
      enforcements: ['BLOCKING'],
      query: 'sql',
    });
  });

  it('reads status counts from the server (tab badges)', async () => {
    api.getDecisionCounts.mockResolvedValue({
      ACTIVE: 3,
      PROPOSED: 2,
      SUPERSEDED: 0,
      REJECTED: 1,
      ARCHIVED: 0,
    });
    const { result } = renderHook(() => useDecisionCounts(), { wrapper });
    await waitFor(() => expect(result.current.ACTIVE).toBe(3));
    expect(result.current.PROPOSED).toBe(2);
    expect(result.current.REJECTED).toBe(1);
  });

  it('applies approve optimistically, then re-syncs from the server', async () => {
    api.listDecisions.mockResolvedValue(page([decision()]));
    // Hold the PATCH in flight so the optimistic window is observable.
    let resolvePatch: (() => void) | undefined;
    api.patchDecision.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePatch = resolve;
        }),
    );
    const { result } = renderHook(() => ({ list: useDecisions(), curate: useCurateDecision() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(1));

    result.current.curate.approve('d1');
    // A mined proposal keeps its MINED origin once approved.
    await waitFor(() =>
      expect(result.current.list.decisions[0]).toMatchObject({ status: 'ACTIVE', tier: 'MINED' }),
    );
    expect(api.patchDecision).toHaveBeenCalledWith('d1', { status: 'approve' });
    // The toast waits for the server.
    expect(toast.success).not.toHaveBeenCalled();

    // Settle: the server now reports the approved state; the invalidation
    // refetch must converge on it.
    api.listDecisions.mockResolvedValue(page([decision({ status: 'ACTIVE' })]));
    resolvePatch?.();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Decision approved', expect.anything()),
    );
    await waitFor(() => expect(result.current.list.decisions[0]?.status).toBe('ACTIVE'));
  });

  it('approving a PROPOSED-tier inference shows it EXPLICIT at once', async () => {
    api.listDecisions.mockResolvedValue(page([decision({ tier: 'PROPOSED' })]));
    api.patchDecision.mockImplementation(() => new Promise<void>(() => {}));
    const { result } = renderHook(() => ({ list: useDecisions(), curate: useCurateDecision() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(1));
    result.current.curate.approve(result.current.list.decisions[0] as Decision);
    await waitFor(() =>
      expect(result.current.list.decisions[0]).toMatchObject({
        status: 'ACTIVE',
        tier: 'EXPLICIT',
      }),
    );
  });

  it('drops a curated row from the queue at once and moves the tab counts', async () => {
    api.listDecisions.mockResolvedValue(page([decision(), decision({ id: 'd2' })]));
    api.getDecisionCounts.mockResolvedValue({
      ACTIVE: 0,
      PROPOSED: 2,
      SUPERSEDED: 0,
      REJECTED: 0,
      ARCHIVED: 0,
    });
    api.patchDecision.mockImplementation(() => new Promise<void>(() => {}));
    const { result } = renderHook(
      () => ({
        queue: useDecisions({ statuses: ['PROPOSED'] }),
        counts: useDecisionCounts(),
        curate: useCurateDecision(),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.queue.decisions).toHaveLength(2));
    await waitFor(() => expect(result.current.counts.PROPOSED).toBe(2));

    result.current.curate.reject(result.current.queue.decisions[0] as Decision);
    // Gone from the queue before the server answers — a second click has nothing to hit.
    await waitFor(() => expect(result.current.queue.decisions.map((d) => d.id)).toEqual(['d2']));
    expect(result.current.counts).toMatchObject({ PROPOSED: 1, REJECTED: 1 });
  });

  it('a reject toast offers Undo, which restores it through the API', async () => {
    // The refetch after the reject sees the server's truth.
    api.listDecisions
      .mockResolvedValueOnce(page([decision()]))
      .mockResolvedValue(page([decision({ status: 'REJECTED' })]));
    api.patchDecision.mockResolvedValue(undefined);
    const { result } = renderHook(() => ({ list: useDecisions(), curate: useCurateDecision() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(1));

    result.current.curate.reject(result.current.list.decisions[0] as Decision);
    await waitFor(() => expect(toast).toHaveBeenCalled());
    const [title, opts] = toast.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(title).toBe('Proposal rejected');
    expect(opts.action.label).toBe('Undo');

    opts.action.onClick();
    await waitFor(() =>
      expect(api.patchDecision).toHaveBeenCalledWith('d1', { status: 'restore' }),
    );
  });

  it('approve-all batches the rows (one call per bulk cap) and refetches once, after it settles', async () => {
    api.listDecisions.mockResolvedValue(
      page([decision({ id: 'd1' }), decision({ id: 'd2' }), decision({ id: 'd3' })]),
    );
    // Hold every batch in flight so the burst is observable mid-flight.
    const resolvers: Array<() => void> = [];
    api.curateDecisions.mockImplementation(
      (ids: string[]) =>
        new Promise((resolve) =>
          resolvers.push(() => resolve(ids.map((id) => ({ id, ok: true })))),
        ),
    );
    const { result } = renderHook(() => ({ list: useDecisions(), curate: useCurateDecision() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(3));
    expect(api.listDecisions).toHaveBeenCalledTimes(1);

    let settled = false;
    void result.current.curate
      .approveMany([decision({ id: 'd1' }), decision({ id: 'd2' }), decision({ id: 'd3' })])
      .then(() => {
        settled = true;
      });

    // One batched call (the cap here is 2: the third waits for the first),
    // never a PATCH per row; the queue shows them optimistically approved
    // before any server response…
    await waitFor(() => expect(api.curateDecisions).toHaveBeenCalledTimes(1));
    expect(api.curateDecisions).toHaveBeenCalledWith(['d1', 'd2'], 'approve');
    expect(api.patchDecision).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(result.current.list.decisions.every((d) => d.status === 'ACTIVE')).toBe(true),
    );
    // …and crucially, no mid-burst refetch that could clobber a pending item.
    expect(api.listDecisions).toHaveBeenCalledTimes(1);

    // Settle every PATCH; the server now reports the approved truth.
    api.listDecisions.mockResolvedValue(
      page([
        decision({ id: 'd1', status: 'ACTIVE', tier: 'EXPLICIT' }),
        decision({ id: 'd2', status: 'ACTIVE', tier: 'EXPLICIT' }),
        decision({ id: 'd3', status: 'ACTIVE', tier: 'EXPLICIT' }),
      ]),
    );
    resolvers[0]?.();
    await waitFor(() => expect(api.curateDecisions).toHaveBeenCalledTimes(2));
    expect(api.curateDecisions).toHaveBeenLastCalledWith(['d3'], 'approve');
    resolvers[1]?.();

    await waitFor(() => expect(settled).toBe(true));
    // Exactly one refetch, after the burst — and all items stay approved.
    await waitFor(() => expect(api.listDecisions).toHaveBeenCalledTimes(2));
    expect(result.current.list.decisions.every((d) => d.status === 'ACTIVE')).toBe(true);
    // One summary, after the fact.
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('Approved 3 decisions', {});
  });

  it('a bulk run reports what failed in one summary, without a toast per row', async () => {
    api.listDecisions.mockResolvedValue(page([decision({ id: 'd1' }), decision({ id: 'd2' })]));
    api.curateDecisions.mockResolvedValue([
      { id: 'd1', ok: true },
      { id: 'd2', ok: false, error: 'Decision not found.' },
    ]);
    const { result } = renderHook(() => ({ list: useDecisions(), curate: useCurateDecision() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(2));

    const tally = await result.current.curate.curateMany('reject', result.current.list.decisions);
    expect(tally).toEqual({ ok: 1, failed: 1 });
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(
      'Rejected 1 decision · 1 failed',
      expect.objectContaining({ action: expect.objectContaining({ label: 'Undo' }) }),
    );
  });

  it('a second click on a row already curated sends nothing', async () => {
    api.listDecisions.mockResolvedValue(page([decision()]));
    api.patchDecision.mockImplementation(() => new Promise<void>(() => {}));
    const { result } = renderHook(() => ({ list: useDecisions(), curate: useCurateDecision() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(1));
    const row = result.current.list.decisions[0] as Decision;
    result.current.curate.approve(row);
    await waitFor(() => expect(result.current.list.decisions[0]?.status).toBe('ACTIVE'));
    // The stale row object from the first click, clicked again.
    result.current.curate.approve(row);
    expect(api.patchDecision).toHaveBeenCalledTimes(1);
  });

  it('keeps the rows and counts on screen while only the search changes', async () => {
    api.listDecisions.mockResolvedValueOnce(page([decision()]));
    api.getDecisionCounts.mockResolvedValueOnce({
      ACTIVE: 0,
      PROPOSED: 1,
      SUPERSEDED: 0,
      REJECTED: 0,
      ARCHIVED: 0,
    });
    const { result, rerender } = renderHook(
      ({ query }: { query: string }) => ({
        list: useDecisions({ statuses: ['PROPOSED'], query }),
        counts: useDecisionCountsQuery({ query }),
      }),
      { wrapper, initialProps: { query: 'sq' } },
    );
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(1));
    await waitFor(() => expect(result.current.counts.counts.PROPOSED).toBe(1));

    // The next search is in flight: no skeleton, no counts dipping to 0.
    api.listDecisions.mockImplementation(() => new Promise(() => {}));
    api.getDecisionCounts.mockImplementation(() => new Promise(() => {}));
    rerender({ query: 'sql' });
    await waitFor(() => expect(result.current.list.isPlaceholderData).toBe(true));
    expect(result.current.list.isLoading).toBe(false);
    expect(result.current.list.decisions).toHaveLength(1);
    expect(result.current.counts.counts.PROPOSED).toBe(1);
    expect(result.current.counts.isPlaceholderData).toBe(true);
  });

  it('loads a different tab fresh rather than showing the last tab’s rows', async () => {
    api.listDecisions.mockResolvedValueOnce(page([decision()]));
    const { result, rerender } = renderHook(
      ({ statuses }: { statuses: Decision['status'][] }) => useDecisions({ statuses }),
      { wrapper, initialProps: { statuses: ['PROPOSED'] as Decision['status'][] } },
    );
    await waitFor(() => expect(result.current.decisions).toHaveLength(1));
    api.listDecisions.mockImplementation(() => new Promise(() => {}));
    rerender({ statuses: ['ACTIVE'] });
    await waitFor(() => expect(result.current.isLoading).toBe(true));
    expect(result.current.decisions).toEqual([]);
  });

  it('restore sends the restore verb and returns an archived decision to active', async () => {
    api.listDecisions.mockResolvedValue(page([decision({ status: 'ARCHIVED' })]));
    api.patchDecision.mockImplementation(() => new Promise<void>(() => {}));
    const { result } = renderHook(() => ({ list: useDecisions(), curate: useCurateDecision() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(1));
    result.current.curate.restore('d1');
    await waitFor(() => expect(result.current.list.decisions[0]?.status).toBe('ACTIVE'));
    expect(api.patchDecision).toHaveBeenCalledWith('d1', { status: 'restore' });
  });

  it('rolls the optimistic update back when the server rejects it', async () => {
    api.listDecisions.mockResolvedValue(page([decision()]));
    let rejectPatch: ((err: Error) => void) | undefined;
    api.patchDecision.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectPatch = reject;
        }),
    );
    const { result } = renderHook(() => ({ list: useDecisions(), curate: useCurateDecision() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(1));

    result.current.curate.reject('d1');
    // Optimistically REJECTED while the PATCH is in flight…
    await waitFor(() => expect(result.current.list.decisions[0]?.status).toBe('REJECTED'));
    // …then restored once the server rejects it.
    rejectPatch?.(new Error('nope'));
    await waitFor(() => expect(result.current.list.decisions[0]?.status).toBe('PROPOSED'));
  });

  it('patches the single-decision cache too (deep links)', async () => {
    api.listDecisions.mockResolvedValue(page([decision()]));
    api.patchDecision.mockResolvedValue(undefined);
    queryClient.setQueryData(qk.decision('live', 'd1'), decision());

    const { result } = renderHook(() => ({ list: useDecisions(), curate: useCurateDecision() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(1));

    result.current.curate.archive('d1');
    await waitFor(() =>
      expect(queryClient.getQueryData<Decision>(qk.decision('live', 'd1'))?.status).toBe(
        'ARCHIVED',
      ),
    );
  });

  it('delete evicts the decision from the list and the single-decision cache', async () => {
    api.listDecisions.mockResolvedValueOnce(page([decision(), decision({ id: 'd2' })]));
    // The post-delete refetch sees the server's truth.
    api.listDecisions.mockResolvedValue(page([decision({ id: 'd2' })]));
    api.deleteDecision.mockResolvedValue(undefined);
    queryClient.setQueryData(qk.decision('live', 'd1'), decision());

    const { result } = renderHook(() => ({ list: useDecisions(), del: useDeleteDecision() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(2));

    result.current.del.mutate({ id: 'd1', title: 'Use pnpm', noun: 'Decision' });
    await waitFor(() => expect(result.current.list.decisions.map((d) => d.id)).toEqual(['d2']));
    expect(queryClient.getQueryData(qk.decision('live', 'd1'))).toBeUndefined();
    expect(api.deleteDecision).toHaveBeenCalledWith('d1');
  });

  it('restores the deleted decision when the server rejects the delete', async () => {
    api.listDecisions.mockResolvedValue(page([decision()]));
    let rejectDelete: ((err: Error) => void) | undefined;
    api.deleteDecision.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDelete = reject;
        }),
    );
    const { result } = renderHook(() => ({ list: useDecisions(), del: useDeleteDecision() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(1));

    result.current.del.mutate({ id: 'd1', title: 'Use pnpm', noun: 'Decision' });
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(0));
    rejectDelete?.(new Error('nope'));
    await waitFor(() => expect(result.current.list.decisions).toHaveLength(1));
  });
});
