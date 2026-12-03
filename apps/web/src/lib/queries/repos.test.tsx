import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as apiModule from '../api';
import type { Repo } from '../types';
import { qk } from './keys';
import {
  RepoEventsBridge,
  activationSummary,
  applyIndexEvent,
  useBulkRepoSettings,
  useIndexRepo,
  useRemoveRepo,
  useSetReposEnabled,
  wasDeleted,
} from './repos';

vi.mock('../api', () => ({
  ApiError: class ApiError extends Error {
    constructor(
      public status: number,
      message: string,
      public code?: string,
    ) {
      super(message);
    }
  },
  openRepoEvents: vi.fn(),
  listRepos: vi.fn(),
  addRepo: vi.fn(),
  indexRepo: vi.fn(),
  reindexRepo: vi.fn(),
  removeRepo: vi.fn(),
  bulkUpdateRepoSettings: vi.fn(),
  setReposEnabled: vi.fn(),
}));
vi.mock('./mode', () => ({ useDataMode: () => 'live' }));
const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
}));
// The repos cache key is org-scoped; the bridge must read the SAME key useRepos
// writes (regression: bridge used the unscoped key → fold silently missed).
const ORG = 'org-9';
vi.mock('../auth', () => ({ useOptionalAuth: () => ({ session: { orgId: ORG } }) }));

const api = (await import('../api')) as unknown as {
  ApiError: typeof apiModule.ApiError;
  removeRepo: ReturnType<typeof vi.fn>;
  addRepo: ReturnType<typeof vi.fn>;
  indexRepo: ReturnType<typeof vi.fn>;
  openRepoEvents: ReturnType<typeof vi.fn>;
  bulkUpdateRepoSettings: ReturnType<typeof vi.fn>;
  setReposEnabled: ReturnType<typeof vi.fn>;
};

const repo = (over: Partial<Repo> = {}): Repo => ({
  id: 'r1',
  name: 'web-platform',
  fullName: 'acme-inc/web-platform',
  defaultBranch: 'main',
  indexState: 'INDEXING',
  prMiningLimit: 100,
  reviewBranchMode: 'default_only',
  reviewBranchPatterns: [],
  reviewTriggerMode: 'on_open_and_commit',
  reviewCheckMode: 'advisory',
  reviewDependencyPrs: false,
  services: [],
  enabled: true,
  ...over,
});

const event = (
  over: Partial<apiModule.RepoIndexStatusEvent> = {},
): apiModule.RepoIndexStatusEvent => ({
  repoId: 'r1',
  status: 'READY',
  lastIndexedSha: 'abc1234',
  progress: null,
  ...over,
});

describe('applyIndexEvent', () => {
  it('patches the repo status and sha', () => {
    const outcome = applyIndexEvent([repo()], event());
    expect(outcome.next?.[0]).toMatchObject({ indexState: 'READY', lastIndexedSha: 'abc1234' });
  });

  it('flags the INDEXING → READY transition exactly once', () => {
    const first = applyIndexEvent([repo()], event());
    expect(first.becameReady).toBe(true);
    // A repeated READY frame is not a new transition.
    const second = applyIndexEvent(first.next ?? undefined, event());
    expect(second.becameReady).toBe(false);
  });

  it('flags the FAILED transition and keeps the previous sha', () => {
    const outcome = applyIndexEvent(
      [repo({ lastIndexedSha: 'old1234' })],
      event({ status: 'FAILED', lastIndexedSha: null }),
    );
    expect(outcome.becameFailed).toBe(true);
    expect(outcome.next?.[0]).toMatchObject({ indexState: 'FAILED', lastIndexedSha: 'old1234' });
  });

  it('returns null for a repo that is not in the cache', () => {
    expect(applyIndexEvent([repo()], event({ repoId: 'other' })).next).toBeNull();
    expect(applyIndexEvent(undefined, event()).next).toBeNull();
  });
});

describe('RepoEventsBridge', () => {
  let queryClient: QueryClient;
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.clearAllMocks();
  });

  it('folds READY frames into the org-scoped cache and invalidates repos + decisions + findings', () => {
    queryClient.setQueryData(qk.repos('live', ORG), [repo()]);
    // Seed stale list entries so invalidation is observable.
    queryClient.setQueryData(qk.decisions('live', 'all'), { pages: [], pageParams: [] });
    queryClient.setQueryData(qk.findings('live', 'all'), { pages: [], pageParams: [] });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    let onStatus: ((e: apiModule.RepoIndexStatusEvent) => void) | undefined;
    api.openRepoEvents.mockImplementation((cb: (e: apiModule.RepoIndexStatusEvent) => void) => {
      onStatus = cb;
      return { close: vi.fn() };
    });

    render(<RepoEventsBridge />, { wrapper });
    expect(onStatus).toBeDefined();
    onStatus?.(event());

    // Folded in place (not the refetch-fallback) — proves the bridge and useRepos
    // share the org-scoped key.
    const repos = queryClient.getQueryData<Repo[]>(qk.repos('live', ORG));
    expect(repos?.[0]?.indexState).toBe('READY');
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.decisionLists('live') });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.findingLists('live') });
    // Indexing also writes the service manifest, which rides on the repo list and
    // nothing else refreshes — without this the Decisions page stays service-less.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.repos('live', ORG) });
    // And every count the index moved: decisions, findings, PRs, usage.
    for (const queryKey of [
      qk.decisionCountLists('live'),
      qk.findingCountLists('live'),
      qk.repoActiveDecisionLists('live'),
      qk.prLists('live'),
      qk.prCountLists('live'),
      qk.prDetails('live'),
      qk.usageLists('live'),
    ]) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey });
    }
  });

  it('a FAILED frame refetches too, for the reason and the moved counts', () => {
    queryClient.setQueryData(qk.repos('live', ORG), [repo()]);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    let onStatus: ((e: apiModule.RepoIndexStatusEvent) => void) | undefined;
    api.openRepoEvents.mockImplementation((cb: (e: apiModule.RepoIndexStatusEvent) => void) => {
      onStatus = cb;
      return { close: vi.fn() };
    });
    render(<RepoEventsBridge />, { wrapper });
    onStatus?.(event({ status: 'FAILED' }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.repos('live', ORG) });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.findingCountLists('live') });
  });

  it('does not invalidate the repo list on a mid-index frame', () => {
    queryClient.setQueryData(qk.repos('live', ORG), [repo({ indexState: 'PENDING' })]);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    let onStatus: ((e: apiModule.RepoIndexStatusEvent) => void) | undefined;
    api.openRepoEvents.mockImplementation((cb: (e: apiModule.RepoIndexStatusEvent) => void) => {
      onStatus = cb;
      return { close: vi.fn() };
    });

    render(<RepoEventsBridge />, { wrapper });
    onStatus?.(event({ status: 'INDEXING', lastIndexedSha: null }));

    expect(invalidate).not.toHaveBeenCalled();
  });

  it('folds a mid-index INDEXING frame, carrying the phase progress', () => {
    queryClient.setQueryData(qk.repos('live', ORG), [repo({ indexState: 'PENDING' })]);
    let onStatus: ((e: apiModule.RepoIndexStatusEvent) => void) | undefined;
    api.openRepoEvents.mockImplementation((cb: (e: apiModule.RepoIndexStatusEvent) => void) => {
      onStatus = cb;
      return { close: vi.fn() };
    });

    render(<RepoEventsBridge />, { wrapper });
    onStatus?.(
      event({ status: 'INDEXING', progress: { phase: 'mining_prs', current: 12, total: 50 } }),
    );

    const repo0 = queryClient.getQueryData<Repo[]>(qk.repos('live', ORG))?.[0];
    expect(repo0?.indexState).toBe('INDEXING');
    expect(repo0?.progress).toEqual({ phase: 'mining_prs', current: 12, total: 50 });
  });

  it('refetches the repo list for an unknown repo instead of patching', () => {
    queryClient.setQueryData(qk.repos('live', ORG), [repo()]);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    let onStatus: ((e: apiModule.RepoIndexStatusEvent) => void) | undefined;
    api.openRepoEvents.mockImplementation((cb: (e: apiModule.RepoIndexStatusEvent) => void) => {
      onStatus = cb;
      return { close: vi.fn() };
    });

    render(<RepoEventsBridge />, { wrapper });
    onStatus?.(event({ repoId: 'brand-new' }));

    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.repos('live', ORG) });
    // The known repo is untouched.
    expect(queryClient.getQueryData<Repo[]>(qk.repos('live', ORG))?.[0]?.indexState).toBe(
      'INDEXING',
    );
  });

  it('closes the stream on unmount', () => {
    const close = vi.fn();
    api.openRepoEvents.mockReturnValue({ close });
    const { unmount } = render(<RepoEventsBridge />, { wrapper });
    unmount();
    expect(close).toHaveBeenCalled();
  });
});

describe('useBulkRepoSettings', () => {
  function setup() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(qk.repos('live', ORG), [
      repo({ id: 'r1' }),
      repo({ id: 'r2', reviewTriggerMode: 'on_open' }),
    ]);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useBulkRepoSettings(), { wrapper });
    const modes = () =>
      queryClient.getQueryData<Repo[]>(qk.repos('live', ORG))?.map((r) => r.reviewTriggerMode);
    return { result, modes };
  }

  it('switches every cached repo at once and asks the server for all', async () => {
    let resolve: (v: { updated: number }) => void = () => {};
    api.bulkUpdateRepoSettings.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const { result, modes } = setup();
    result.current.mutate({ settings: { reviewTriggerMode: 'manual' } });
    await waitFor(() => expect(modes()).toEqual(['manual', 'manual']));
    expect(api.bulkUpdateRepoSettings).toHaveBeenCalledWith('all', {
      reviewTriggerMode: 'manual',
    });
    resolve({ updated: 2 });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  it('changes only the given repos when it has some', async () => {
    api.bulkUpdateRepoSettings.mockResolvedValue({ updated: 1 });
    const { result, modes } = setup();
    result.current.mutate({ settings: { reviewTriggerMode: 'manual' }, repoIds: ['r2'] });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.bulkUpdateRepoSettings).toHaveBeenCalledWith(['r2'], {
      reviewTriggerMode: 'manual',
    });
    expect(modes()).toEqual(['on_open_and_commit', 'manual']);
  });

  it('rolls the list back when the server refuses', async () => {
    api.bulkUpdateRepoSettings.mockRejectedValue(new Error('nope'));
    const { result, modes } = setup();
    result.current.mutate({ settings: { reviewTriggerMode: 'manual' } });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(modes()).toEqual(['on_open_and_commit', 'on_open']);
  });
});

describe('activationSummary', () => {
  it('counts what turned on, what indexes, and why the rest stayed off', () => {
    expect(
      activationSummary(
        [
          { id: 'a', enabled: true, indexing: true },
          { id: 'b', enabled: true, indexing: false },
          { id: 'c', enabled: false, indexing: false, skipped: 'not_connected' },
        ],
        true,
      ),
    ).toEqual({
      title: 'Turned on 2 repositories',
      description:
        '1 indexing in the background. 1 left off: not connected through the GitHub app.',
      ok: false,
    });
  });

  it('a repo never indexed is left for its first index', () => {
    expect(
      activationSummary(
        [{ id: 'a', enabled: false, indexing: false, skipped: 'not_indexed' }],
        true,
      ),
    ).toEqual({
      title: 'Turned on 0 repositories',
      description: '1 left off: not indexed yet — index it first.',
      ok: false,
    });
  });

  it('a plain turn-off', () => {
    expect(activationSummary([{ id: 'a', enabled: false, indexing: false }], false)).toEqual({
      title: 'Turned off 1 repository',
      ok: true,
    });
  });
});

describe('useSetReposEnabled', () => {
  it('turning off is optimistic; the server is asked', async () => {
    api.setReposEnabled.mockResolvedValue({
      results: [{ id: 'r1', enabled: false, indexing: false }],
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(qk.repos('live', ORG), [repo({ id: 'r1' })]);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useSetReposEnabled(), { wrapper });
    result.current.mutate({ repoIds: ['r1'], enabled: false });
    await waitFor(() =>
      expect(queryClient.getQueryData<Repo[]>(qk.repos('live', ORG))?.[0]).toMatchObject({
        enabled: false,
      }),
    );
    expect(api.setReposEnabled).toHaveBeenCalledWith(['r1'], false);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });
});

describe('useIndexRepo', () => {
  const gh = {
    githubRepoId: 7,
    fullName: 'acme-inc/new-service',
    defaultBranch: 'main',
    installationId: 99,
    alreadyAdded: false,
    claimedElsewhere: false,
  };
  const wrap =
    (queryClient: QueryClient) =>
    ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

  beforeEach(() => {
    push.mockReset();
    api.addRepo.mockReset();
    api.indexRepo.mockReset();
  });

  it('adds a GitHub repo first, then indexes it with its review mode, and opens it', async () => {
    api.addRepo.mockResolvedValue(repo({ id: 'new', indexState: 'NOT_INDEXED', enabled: false }));
    api.indexRepo.mockResolvedValue(undefined);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(qk.repos('live', ORG), []);
    const { result } = renderHook(() => useIndexRepo(), { wrapper: wrap(queryClient) });
    result.current.mutate({ gh, reviewTriggerMode: 'manual', prMiningLimit: 50, open: true });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.addRepo).toHaveBeenCalledWith(expect.objectContaining({ githubRepoId: 7 }));
    expect(api.indexRepo).toHaveBeenCalledWith('new', {
      reviewTriggerMode: 'manual',
      prMiningLimit: 50,
    });
    expect(queryClient.getQueryData<Repo[]>(qk.repos('live', ORG))?.[0]).toMatchObject({
      id: 'new',
      enabled: true,
      indexState: 'PENDING',
      reviewTriggerMode: 'manual',
    });
    expect(push).toHaveBeenCalledWith('/repos/new');
  });

  it('a failed index toasts why', async () => {
    const { toast } = await import('sonner');
    vi.mocked(toast.error).mockClear();
    api.indexRepo.mockRejectedValue(new api.ApiError(500, 'Something broke.'));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useIndexRepo(), { wrapper: wrap(queryClient) });
    result.current.mutate({
      repo: repo({ id: 'r1', indexState: 'NOT_INDEXED' }),
      reviewTriggerMode: 'on_open',
      prMiningLimit: 100,
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.addRepo).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('Could not index the repository', {
      description: 'Something broke.',
    });
    expect(push).not.toHaveBeenCalled();
  });
});

describe('useRemoveRepo', () => {
  const wrap =
    (queryClient: QueryClient) =>
    ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

  beforeEach(() => {
    push.mockReset();
    api.removeRepo.mockReset();
  });

  it('keeps the repo (and the page) until the server confirms, then leaves and drops it', async () => {
    let confirm: () => void = () => {};
    api.removeRepo.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          confirm = resolve;
        }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(qk.repos('live', ORG), [repo({ id: 'gone' }), repo({ id: 'kept' })]);
    const { result } = renderHook(() => useRemoveRepo(), { wrapper: wrap(queryClient) });
    result.current.mutate({ id: 'gone' });
    await waitFor(() => expect(api.removeRepo).toHaveBeenCalledWith('gone'));
    // In flight: nothing moved yet.
    expect(queryClient.getQueryData<Repo[]>(qk.repos('live', ORG))).toHaveLength(2);
    expect(push).not.toHaveBeenCalled();

    confirm();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(push).toHaveBeenCalledWith('/repos');
    expect(queryClient.getQueryData<Repo[]>(qk.repos('live', ORG))?.map((r) => r.id)).toEqual([
      'kept',
    ]);
    expect(wasDeleted('gone')).toBe(true);
    const { toast } = await import('sonner');
    expect(toast.success).toHaveBeenCalledWith('Repository deleted', expect.anything());
  });

  it('a refusal (an owner-only action) leaves everything where it was', async () => {
    api.removeRepo.mockRejectedValue(new api.ApiError(403, 'Only owners can do that.'));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(qk.repos('live', ORG), [repo({ id: 'stays' })]);
    const { result } = renderHook(() => useRemoveRepo(), { wrapper: wrap(queryClient) });
    result.current.mutate({ id: 'stays' });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(queryClient.getQueryData<Repo[]>(qk.repos('live', ORG))).toHaveLength(1);
    expect(push).not.toHaveBeenCalled();
    expect(wasDeleted('stays')).toBe(false);
  });
});
