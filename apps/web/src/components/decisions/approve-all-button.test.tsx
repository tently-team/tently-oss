import type { Decision } from '@/lib/types';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const curateMany = vi.fn().mockResolvedValue({ ok: 2, failed: 0 });
vi.mock('@/lib/queries/decisions', () => ({ useCurateDecision: () => ({ curateMany }) }));
vi.mock('@/lib/permissions', () => ({
  Can: ({ children }: { children: React.ReactNode }) => children,
}));

const { ApproveAllButton, approveAllSummary } = await import('./approve-all-button');

afterEach(() => {
  cleanup();
  curateMany.mockClear();
});

function decision(id: string, over: Partial<Decision> = {}): Decision {
  return {
    id,
    repoId: 'r1',
    repo: 'app',
    title: `Rule ${id}`,
    rationale: '',
    tier: 'PROPOSED',
    status: 'PROPOSED',
    enforcement: 'ADVISORY',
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

describe('approveAllSummary', () => {
  it('splits the count by kind and says how many will be enforced', () => {
    expect(
      approveAllSummary([
        { enforcement: 'BLOCKING' },
        { enforcement: 'BLOCKING' },
        { enforcement: 'ADVISORY' },
      ]),
    ).toEqual({
      title: '2 decisions and 1 pattern',
      enforced: 'The 2 decisions can fail a pull request as soon as they are approved.',
    });
    expect(approveAllSummary([{ enforcement: 'ADVISORY' }])).toEqual({
      title: '1 pattern',
      enforced: null,
    });
  });
});

describe('ApproveAllButton', () => {
  it('approves exactly the proposals it lists, and nothing else', async () => {
    const rows = [
      decision('a', { enforcement: 'BLOCKING' }),
      decision('b'),
      decision('c', { status: 'ACTIVE' }),
    ];
    render(<ApproveAllButton decisions={rows} />);
    fireEvent.click(screen.getByRole('button', { name: /Approve all/ }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Approve 1 decision and 1 pattern?')).toBeTruthy();
    const listed = within(within(dialog).getByRole('list')).getAllByRole('listitem');
    expect(listed.map((li) => li.textContent)).toEqual([
      expect.stringContaining('Rule a'),
      expect.stringContaining('Rule b'),
    ]);
    expect(within(dialog).getByText(/can fail a pull request/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve 2' }));
    expect(curateMany).toHaveBeenCalledWith('approve', [rows[0], rows[1]]);
  });

  it('renders nothing when there is nothing to approve', () => {
    const { container } = render(
      <ApproveAllButton decisions={[decision('a', { status: 'ACTIVE' })]} />,
    );
    expect(container.textContent).toBe('');
  });
});
