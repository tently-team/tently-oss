import type { Finding } from '@/lib/types';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import FindingsPage from './page';

let findings: Finding[];
let search = '';
const replace = vi.fn((url: string) => {
  search = url.includes('?') ? url.slice(url.indexOf('?')) : '';
  window.history.replaceState(null, '', url);
});
const setStateMany = vi.fn();
const lastFilters: Array<Record<string, unknown>> = [];
let detailOpen: string | null = null;
let closeDetail: () => void = () => {};

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  usePathname: () => '/repos/r1/findings',
  useParams: () => ({ repoId: 'r1' }),
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ role: 'member', can: () => true }),
}));
vi.mock('@/lib/queries/decisions', () => ({ useDecision: () => ({ data: undefined }) }));
vi.mock('@/lib/queries/prs', () => ({ usePrCounts: () => ({ open: 1, clear: 0, all: 1 }) }));
vi.mock('@/lib/queries/repos', () => ({ useRepos: () => ({ data: [] }) }));
vi.mock('@/lib/queries/findings', () => ({
  useFindingActions: () => ({ setStateMany, setState: vi.fn(), setFeedback: vi.fn() }),
  useFindings: (opts: Record<string, unknown>) => {
    lastFilters.push(opts);
    return {
      findings,
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
      hasMore: false,
      isLoadingMore: false,
      loadMore: vi.fn(),
    };
  },
  useFindingCounts: () => ({ POSTED: findings.length, RESOLVED: 0, DISMISSED: 0 }),
}));
vi.mock('@/components/findings/finding-detail', () => ({
  FindingDetail: ({ findingId, onClose }: { findingId: string | null; onClose: () => void }) => {
    detailOpen = findingId;
    closeDetail = onClose;
    return null;
  },
}));
vi.mock('@/components/findings/feedback-buttons', () => ({ FeedbackButtons: () => null }));
vi.mock('@/components/ui/tooltip', () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/layout/document-title', () => ({ DocumentTitle: () => null }));
// framer-motion's layout animations need a real layout engine.
vi.mock('framer-motion', () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
  motion: {
    div: ({ children, className }: { children: ReactNode; className?: string }) => (
      <div className={className}>{children}</div>
    ),
  },
}));

const finding = (id: string, over: Partial<Finding> = {}): Finding => ({
  id,
  repoId: 'r1',
  repo: 'web',
  prNumber: 7,
  prTitle: 'Refactor',
  author: 'alice',
  commitSha: 'abc1234',
  category: 'REGRESSION',
  severity: 'HIGH',
  confidence: 0.8,
  title: `Finding ${id}`,
  body: 'body',
  location: { path: 'a.ts', line: 3 },
  impactedSymbolUids: [],
  state: 'POSTED',
  feedback: null,
  createdAt: '2026-07-01T00:00:00.000Z',
  ...over,
});

beforeEach(() => {
  findings = [finding('a'), finding('b'), finding('c')];
  search = '';
  window.history.replaceState(null, '', '/repos/r1/findings');
  lastFilters.length = 0;
});

afterEach(() => {
  cleanup();
  replace.mockClear();
  setStateMany.mockReset();
});

describe('Findings', () => {
  it('reads the tab, filters and search from the URL', () => {
    search = '?tab=resolved&severity=HIGH,CRITICAL&category=DRIFT&q=caller';
    window.history.replaceState(null, '', `/repos/r1/findings${search}`);
    render(<FindingsPage />);
    expect(lastFilters.at(-1)).toMatchObject({
      states: ['RESOLVED'],
      severities: ['HIGH', 'CRITICAL'],
      categories: ['DRIFT'],
      query: 'caller',
    });
    expect(
      (screen.getByRole('textbox', { name: /Search findings/ }) as HTMLInputElement).value,
    ).toBe('caller');
  });

  it('writes a severity filter back to the URL', () => {
    render(<FindingsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Critical severity' }));
    expect(replace).toHaveBeenLastCalledWith('/repos/r1/findings?severity=CRITICAL', {
      scroll: false,
    });
    expect(lastFilters.at(-1)).toMatchObject({ severities: ['CRITICAL'] });
  });

  it('opening a finding puts it in the URL, closing the sheet takes it off', () => {
    render(<FindingsPage />);
    fireEvent.click(screen.getByText('Finding b'));
    expect(detailOpen).toBe('b');
    expect(replace).toHaveBeenLastCalledWith('/repos/r1/findings?finding=b', { scroll: false });
    closeDetail();
    expect(replace).toHaveBeenLastCalledWith('/repos/r1/findings', { scroll: false });
  });

  it('selects rows (shift-click for a range) and resolves or dismisses them together', () => {
    render(<FindingsPage />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select “Finding a”' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select “Finding c”' }), {
      shiftKey: true,
    });
    expect(screen.getByText('3 selected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Resolve 3/ }));
    expect(setStateMany).toHaveBeenCalledWith(['a', 'b', 'c'], 'RESOLVED', expect.anything());
    expect(screen.queryByText(/selected$/)).toBeNull();
  });

  it('reopens the settled ones of a selection', () => {
    findings = [finding('a', { state: 'DISMISSED' }), finding('b')];
    render(<FindingsPage />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all 2 shown' }));
    fireEvent.click(screen.getByRole('button', { name: /Reopen 1/ }));
    expect(setStateMany).toHaveBeenCalledWith(['a'], 'POSTED', expect.anything());
  });
});
