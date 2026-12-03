import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FindingPage, PrPage } from '../api';
import type { Finding, PrSummary } from '../types';
import { qk } from './keys';

vi.mock('../api', () => ({
  listRepos: vi.fn(),
  listFindings: vi.fn(),
  getFindingCounts: vi.fn(),
  getFinding: vi.fn(),
  setFindingStateApi: vi.fn(),
  setFindingsStateApi: vi.fn(),
  sendFindingFeedback: vi.fn(),
}));
vi.mock('./mode', () => ({ useDataMode: () => 'live' }));
vi.mock('../scope', () => ({ useScope: () => ({ activeRepoId: 'all' }) }));
vi.mock('../auth', () => ({ useOptionalAuth: () => ({ session: { orgId: 'org-1' } }) }));
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
}));

const api = (await import('../api')) as unknown as {
  setFindingStateApi: ReturnType<typeof vi.fn>;
  setFindingsStateApi: ReturnType<typeof vi.fn>;
  sendFindingFeedback: ReturnType<typeof vi.fn>;
};
const { patchFindingPages, patchPrDetail, patchPrPages, useFindingActions } = await import(
  './findings'
);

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
  location: { path: 'a.ts', line: 3 },
  impactedSymbolUids: [],
  state: 'POSTED',
  feedback: null,
  createdAt: '2026-07-01T00:00:00.000Z',
  ...over,
});

const pr = (over: Partial<PrSummary> = {}): PrSummary => ({
  repoId: 'r1',
  repo: 'web',
  prNumber: 7,
  prTitle: 'Refactor',
  author: 'alice',
  headSha: 'abc1234',
  counts: { POSTED: 2, RESOLVED: 0, DISMISSED: 0 },
  total: 2,
  maxOpenSeverity: 'HIGH',
  needsAttention: true,
  latestActivityAt: '2026-07-01T00:00:00.000Z',
  lastReview: {
    status: 'completed',
    headSha: 'abc1234',
    finishedAt: '2026-07-01T00:00:00.000Z',
    findingsCount: 2,
  },
  ...over,
});

const pages = <T,>(page: T) => ({ pages: [page], pageParams: [undefined] });

describe('patching a PR when its findings move', () => {
  it('recounts a PR page from its findings', () => {
    const detail = {
      summary: pr(),
      findings: [finding({ id: 'a', severity: 'CRITICAL' }), finding({ id: 'b', severity: 'LOW' })],
    };
    const next = patchPrDetail(detail, new Set(['a']), { state: 'RESOLVED' });
    expect(next?.summary.counts).toEqual({ POSTED: 1, RESOLVED: 1, DISMISSED: 0 });
    expect(next?.summary.maxOpenSeverity).toBe('LOW');
    expect(next?.summary.needsAttention).toBe(true);
    const cleared = patchPrDetail(next, new Set(['b']), { state: 'DISMISSED' });
    expect(cleared?.summary.needsAttention).toBe(false);
    expect(cleared?.summary.maxOpenSeverity).toBeNull();
    // Not on this PR: untouched (same object).
    expect(patchPrDetail(detail, new Set(['zzz']), { state: 'RESOLVED' })).toBe(detail);
  });

  it('a failed last review keeps a PR needing attention with nothing open', () => {
    const detail = {
      summary: pr({
        counts: { POSTED: 1, RESOLVED: 0, DISMISSED: 0 },
        lastReview: {
          status: 'failed',
          headSha: 'x',
          finishedAt: '2026-07-01T00:00:00.000Z',
          findingsCount: null,
        },
      }),
      findings: [finding({ id: 'a' })],
    };
    expect(
      patchPrDetail(detail, new Set(['a']), { state: 'RESOLVED' })?.summary.needsAttention,
    ).toBe(true);
  });

  it('moves the tallies on PR list rows', () => {
    const data = pages<PrPage>({ prs: [pr(), pr({ prNumber: 8 })] });
    const next = patchPrPages(data, [
      { repoId: 'r1', prNumber: 7, from: 'POSTED', to: 'RESOLVED' },
      { repoId: 'r1', prNumber: 7, from: 'POSTED', to: 'DISMISSED' },
    ]);
    const [seven, eight] = next?.pages[0]?.prs ?? [];
    expect(seven?.counts).toEqual({ POSTED: 0, RESOLVED: 1, DISMISSED: 1 });
    expect(seven?.needsAttention).toBe(false);
    expect(seven?.maxOpenSeverity).toBeNull();
    expect(eight?.counts.POSTED).toBe(2);
  });

  it('patches findings across list pages by id set', () => {
    const data = pages<FindingPage>({ findings: [finding({ id: 'a' }), finding({ id: 'b' })] });
    const next = patchFindingPages(data, new Set(['b']), { state: 'DISMISSED' });
    expect(next?.pages[0]?.findings.map((f) => f.state)).toEqual(['POSTED', 'DISMISSED']);
  });
});

describe('useFindingActions', () => {
  let queryClient: QueryClient;
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.clearAllMocks();
    // The finding in a list, on its PR page, and on the PR lists and counts.
    queryClient.setQueryData(
      qk.findings('live', 'all', { states: ['POSTED'] }),
      pages<FindingPage>({
        findings: [finding({ id: 'a' }), finding({ id: 'b', severity: 'LOW' })],
      }),
    );
    queryClient.setQueryData(qk.pr('live', 'r1', 7), {
      summary: pr(),
      findings: [finding({ id: 'a' }), finding({ id: 'b', severity: 'LOW' })],
    });
    queryClient.setQueryData(qk.prs('live', 'all', {}), pages<PrPage>({ prs: [pr()] }));
    queryClient.setQueryData(qk.prCounts('live', 'all', {}), { open: 3, clear: 1, all: 4 });
    queryClient.setQueryData(qk.prCounts('live', 'all', { query: 'x' }), {
      open: 1,
      clear: 0,
      all: 1,
    });
  });

  it('resolving many patches the PR page, its list row and the unfiltered counts, then refetches', async () => {
    let finish: () => void = () => {};
    api.setFindingsStateApi.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          finish = () => resolve(2);
        }),
    );
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useFindingActions(), { wrapper });
    result.current.setStateMany(['a', 'b'], 'RESOLVED');

    await waitFor(() =>
      expect(api.setFindingsStateApi).toHaveBeenCalledWith(['a', 'b'], 'RESOLVED'),
    );
    const detail = queryClient.getQueryData<{ summary: PrSummary }>(qk.pr('live', 'r1', 7));
    expect(detail?.summary.counts).toEqual({ POSTED: 0, RESOLVED: 2, DISMISSED: 0 });
    expect(detail?.summary.needsAttention).toBe(false);
    const row = queryClient.getQueryData<{ pages: PrPage[] }>(qk.prs('live', 'all', {}))?.pages[0]
      ?.prs[0];
    expect(row?.needsAttention).toBe(false);
    expect(queryClient.getQueryData(qk.prCounts('live', 'all', {}))).toEqual({
      open: 2,
      clear: 2,
      all: 4,
    });
    // A filtered count may not include the PR: left for the refetch.
    expect(queryClient.getQueryData(qk.prCounts('live', 'all', { query: 'x' }))).toEqual({
      open: 1,
      clear: 0,
      all: 1,
    });

    finish();
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.prDetails('live') }),
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.prLists('live') });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.prCountLists('live') });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.findingCountLists('live') });
  });

  it('rolls the PR caches back when the server refuses', async () => {
    api.setFindingStateApi.mockRejectedValue(new Error('nope'));
    const { result } = renderHook(() => useFindingActions(), { wrapper });
    result.current.setState('a', 'DISMISSED');
    await waitFor(() => expect(api.setFindingStateApi).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        queryClient.getQueryData<{ summary: PrSummary }>(qk.pr('live', 'r1', 7))?.summary.counts
          .POSTED,
      ).toBe(2),
    );
    expect(queryClient.getQueryData(qk.prCounts('live', 'all', {}))).toEqual({
      open: 3,
      clear: 1,
      all: 4,
    });
  });

  it('taking a vote back is sent to the server, and shows on the PR page', async () => {
    api.sendFindingFeedback.mockResolvedValue(undefined);
    queryClient.setQueryData(qk.pr('live', 'r1', 7), {
      summary: pr(),
      findings: [finding({ id: 'a', feedback: 'THUMBS_DOWN' })],
    });
    const { result } = renderHook(() => useFindingActions(), { wrapper });
    result.current.setFeedback('a', null);
    await waitFor(() => expect(api.sendFindingFeedback).toHaveBeenCalledWith('a', null));
    expect(
      queryClient.getQueryData<{ findings: Finding[] }>(qk.pr('live', 'r1', 7))?.findings[0]
        ?.feedback,
    ).toBeNull();
  });
});
