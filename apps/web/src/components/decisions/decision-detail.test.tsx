import { TooltipProvider } from '@/components/ui/tooltip';
import type { Decision } from '@/lib/types';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const curate = {
  approve: vi.fn(),
  reject: vi.fn(),
  archive: vi.fn(),
  restore: vi.fn(),
  edit: vi.fn(),
  curateMany: vi.fn(),
};
let fetched: { data?: Decision; isError: boolean } = { isError: false };
let listed: Decision[] = [];

vi.mock('@/lib/queries/decisions', () => ({
  useCurateDecision: () => curate,
  useDecision: () => fetched,
  useDecisionImpact: () => ({ findings: 0, lastCitedAt: null }),
  useDecisions: () => ({ decisions: listed, isLoading: false }),
  useDeleteDecision: () => ({ mutate: vi.fn() }),
  useDecisionHistory: () => ({
    events: [],
    isLoading: false,
    isError: false,
    hasMore: false,
    loadMore: () => {},
  }),
}));
vi.mock('@/lib/queries/mode', () => ({ useDataMode: () => 'live' }));
vi.mock('@/lib/queries/repos', () => ({
  useRepos: () => ({
    data: [{ id: 'r1', name: 'app', fullName: 'acme/app', defaultBranch: 'main', services: [] }],
  }),
  useRepoServices: () => [],
}));
vi.mock('@/lib/permissions', () => ({
  Can: ({ children }: { children: React.ReactNode }) => children,
  usePermissions: () => ({ can: () => true }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/components/markdown', () => ({
  Markdown: ({ children }: { children: string }) => <p>{children}</p>,
}));

const { DecisionDetail, isDraftDirty } = await import('./decision-detail');

beforeAll(() => {
  // Radix ScrollArea measures with ResizeObserver, which jsdom lacks.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  fetched = { isError: false };
  listed = [];
});

function decision(id: string, over: Partial<Decision> = {}): Decision {
  return {
    id,
    repoId: 'r1',
    repo: 'app',
    title: `Rule ${id}`,
    rationale: 'Because.',
    tier: 'PROPOSED',
    status: 'PROPOSED',
    enforcement: 'BLOCKING',
    scope: { includePaths: [], excludePaths: [], modules: [] },
    exemplars: [],
    provenance: [],
    signals: { confidence: 0.8, reinforcement: 0, halfLifeDays: 180, acceptRate: null },
    version: 1,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    ...over,
  };
}

function open(props: Partial<React.ComponentProps<typeof DecisionDetail>> & { id: string }) {
  const onClose = vi.fn();
  const onNavigate = vi.fn();
  render(
    <TooltipProvider>
      <DecisionDetail
        decisionId={props.id}
        siblings={props.siblings}
        onNavigate={onNavigate}
        onClose={onClose}
      />
    </TooltipProvider>,
  );
  return { onClose, onNavigate };
}

describe('isDraftDirty', () => {
  const d = decision('a', { scope: { includePaths: ['apps/**'], excludePaths: [], modules: [] } });
  const draft = { ...d };

  it('is clean when nothing would be saved differently', () => {
    expect(isDraftDirty(d, draft)).toBe(false);
    // An untouched "Add path" row and stray spaces aren't changes.
    expect(
      isDraftDirty(d, {
        ...draft,
        title: ` ${d.title} `,
        scope: { includePaths: ['apps/**', ''], excludePaths: [], modules: [] },
      }),
    ).toBe(false);
  });

  it('is dirty once any field changes', () => {
    expect(isDraftDirty(d, { ...draft, rationale: 'New reasons' })).toBe(true);
    expect(isDraftDirty(d, { ...draft, enforcement: 'ADVISORY' })).toBe(true);
    expect(
      isDraftDirty(d, { ...draft, scope: { ...d.scope, excludePaths: ['apps/legacy/**'] } }),
    ).toBe(true);
  });
});

describe('DecisionDetail', () => {
  it('asks before Esc throws away an edit, and steps are off while editing', () => {
    const rows = [decision('a'), decision('b')];
    listed = rows;
    const { onClose, onNavigate } = open({ id: 'a', siblings: rows });

    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    expect(screen.getByRole('button', { name: 'Next decision' })).toHaveProperty('disabled', true);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onNavigate).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Rule a, sharper' } });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.getByText('Discard your changes?')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByDisplayValue('Rule a, sharper')).toBeTruthy();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('closes on Esc without asking when nothing changed', () => {
    listed = [decision('a')];
    const { onClose } = open({ id: 'a' });
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByText('Discard your changes?')).toBeNull();
    expect(onClose).toHaveBeenCalled();
  });

  it('won’t save an empty title', () => {
    listed = [decision('a')];
    open({ id: 'a' });
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: '   ' } });
    expect(screen.getByText('A title is required.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Save changes/ })).toHaveProperty('disabled', true);
  });

  it('saves the scope with blank path rows dropped', () => {
    listed = [decision('a', { status: 'ACTIVE', tier: 'MINED' })];
    open({ id: 'a' });
    fireEvent.click(screen.getByRole('button', { name: /Edit decision/ }));
    fireEvent.click(screen.getByRole('button', { name: /Add path/ }));
    fireEvent.change(screen.getByLabelText('Applies to 1'), { target: { value: ' apps/api/** ' } });
    fireEvent.click(screen.getByRole('button', { name: /Add path/ }));
    fireEvent.click(screen.getByRole('button', { name: /Save changes/ }));
    expect(curate.edit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a' }),
      expect.objectContaining({
        scope: { includePaths: ['apps/api/**'], excludePaths: [], modules: [] },
      }),
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) }),
    );
  });

  it('a failed save keeps the editor and what was typed; a good one closes it', () => {
    listed = [decision('a', { status: 'ACTIVE', tier: 'MINED' })];
    open({ id: 'a' });
    fireEvent.click(screen.getByRole('button', { name: /Edit decision/ }));
    const title = screen.getByLabelText(/Title/) as HTMLInputElement;
    fireEvent.change(title, { target: { value: 'A sharper title' } });
    fireEvent.click(screen.getByRole('button', { name: /Save changes/ }));
    const opts = curate.edit.mock.calls.at(-1)?.[2] as {
      onSuccess: () => void;
      onError: () => void;
    };
    act(() => opts.onError());
    expect(screen.getByDisplayValue('A sharper title')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Save changes/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Save changes/ }));
    const retry = curate.edit.mock.calls.at(-1)?.[2] as { onSuccess: () => void };
    act(() => retry.onSuccess());
    expect(screen.queryByRole('button', { name: /Save changes/ })).toBeNull();
  });

  it('Approve & next approves and opens the next one in the on-screen order', () => {
    const rows = [decision('a'), decision('b')];
    listed = rows;
    const { onNavigate, onClose } = open({ id: 'a', siblings: rows });
    fireEvent.click(screen.getByRole('button', { name: /Approve & next/ }));
    expect(curate.approve).toHaveBeenCalledWith(rows[0]);
    expect(onNavigate).toHaveBeenCalledWith('b');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a rejected decision can be restored or approved, and shows no Proposed tier', () => {
    listed = [decision('a', { status: 'REJECTED' })];
    open({ id: 'a' });
    expect(screen.getByRole('button', { name: /Restore to the queue/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Approve$/ })).toBeTruthy();
    expect(screen.queryByText('Proposed')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Restore to the queue/ }));
    expect(curate.restore).toHaveBeenCalled();
  });

  it('a repo-wide decision says so instead of showing an empty scope', () => {
    listed = [decision('a', { status: 'ACTIVE' })];
    open({ id: 'a' });
    expect(screen.getByText('Whole repository')).toBeTruthy();
  });

  it('exemplar paths open on GitHub', () => {
    listed = [decision('a', { status: 'ACTIVE', exemplars: [{ path: 'src/repo.ts' }] })];
    open({ id: 'a' });
    expect(screen.getByRole('link', { name: /src\/repo\.ts/ }).getAttribute('href')).toBe(
      'https://github.com/acme/app/blob/main/src/repo.ts',
    );
  });

  it('a bad link says the decision wasn’t found', () => {
    fetched = { isError: true };
    open({ id: 'missing' });
    expect(screen.getByText('Decision not found')).toBeTruthy();
  });

  it('copies the decision’s own link, whatever page it was opened on', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    listed = [decision('a', { enforcement: 'ADVISORY' })];
    open({ id: 'a' });
    fireEvent.click(screen.getByRole('button', { name: /Copy link/ }));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/repos/r1/patterns?d=a`);
  });
});
