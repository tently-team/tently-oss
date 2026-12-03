import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

let mode: 'live' | 'demo' = 'live';
vi.mock('../api', () => ({
  getUsage: vi.fn(),
  listUsagePrs: vi.fn(),
}));
vi.mock('./mode', () => ({ useDataMode: () => mode }));
vi.mock('../auth', () => ({ useAuth: () => ({ session: { orgId: 'org-1' } }) }));

const api = (await import('../api')) as unknown as {
  getUsage: ReturnType<typeof vi.fn>;
  listUsagePrs: ReturnType<typeof vi.fn>;
};
const { useUsage, useUsagePrs } = await import('./usage');

function wrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mode = 'live';
});

describe('useUsage', () => {
  it('live: reads the requested window from the API', async () => {
    api.getUsage.mockResolvedValue({ windowDays: 7 });
    const { result } = renderHook(() => useUsage(7), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.getUsage).toHaveBeenCalledWith(7, undefined);
    expect(result.current.data).toEqual({ windowDays: 7 });
  });

  it('live: a repo page asks for that repo, cached apart from the workspace', async () => {
    api.getUsage.mockResolvedValue({ windowDays: 30 });
    const w = wrapper();
    const { result } = renderHook(() => [useUsage(30), useUsage(30, 'repo-1')] as const, {
      wrapper: w,
    });
    await waitFor(() => expect(result.current.every((q) => q.isSuccess)).toBe(true));
    expect(api.getUsage).toHaveBeenCalledWith(30, undefined);
    expect(api.getUsage).toHaveBeenCalledWith(30, 'repo-1');
  });

  it('demo: derives a summary locally without touching the API', async () => {
    mode = 'demo';
    const { result } = renderHook(() => useUsage(30), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.getUsage).not.toHaveBeenCalled();
    expect(result.current.data?.daily).toHaveLength(30);
    expect(result.current.data).not.toHaveProperty('allowance');
  });
});

describe('useUsagePrs', () => {
  it('live: follows the server cursor page by page', async () => {
    api.listUsagePrs
      .mockResolvedValueOnce({ items: [{ prNumber: 1 }], nextCursor: 'c1' })
      .mockResolvedValueOnce({ items: [{ prNumber: 2 }] });
    const { result } = renderHook(() => useUsagePrs(30), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.hasNextPage).toBe(true);
    await result.current.fetchNextPage();
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
    expect(api.listUsagePrs).toHaveBeenLastCalledWith(30, 'c1', undefined);
    expect(result.current.hasNextPage).toBe(false);
  });
});
