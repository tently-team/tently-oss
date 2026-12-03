import { TooltipProvider } from '@/components/ui/tooltip';
import type { ImportedDecision } from '@/lib/api';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const candidates: ImportedDecision[] = [
  {
    decision: {
      title: 'Keep files under 300 lines',
      rationale: '',
      tier: 'MANUAL',
      enforcement: 'ADVISORY',
      scope: { includePaths: [], excludePaths: [], modules: [] },
      exemplars: [],
      provenance: [],
      signals: { confidence: 0.8 },
    },
    sourceQuote: 'Files stay short.',
    duplicateOf: null,
  },
];
const extract = vi.fn((_vars: unknown, opts: { onSuccess: (c: ImportedDecision[]) => void }) =>
  opts.onSuccess(candidates),
);
const save = vi.fn();

vi.mock('@/lib/queries/decisions', () => ({
  useImportDecisions: () => ({ mutate: extract, isPending: false }),
  useSaveImportedDecisions: () => ({ mutate: save, isPending: false }),
}));
vi.mock('@/lib/queries/mode', () => ({ useDataMode: () => 'live' }));
vi.mock('@/lib/queries/repos', () => ({ useRepoServices: () => [] }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const { ImportDecisionsDialog, countLabel } = await import('./import-decisions-dialog');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function openDialog() {
  const onOpenChange = vi.fn();
  render(
    <TooltipProvider>
      <ImportDecisionsDialog repoId="r1" open onOpenChange={onOpenChange} />
    </TooltipProvider>,
  );
  return onOpenChange;
}

/** Drop a file on the zone and extract — the review step. */
function extractOne() {
  const zone = screen.getByText(/Choose a file or drop it here/).closest('label') as HTMLElement;
  const file = new File(['# rules'], 'rules.md', { type: 'text/markdown' });
  fireEvent.dragOver(zone, { dataTransfer: { files: [file] } });
  fireEvent.drop(zone, { dataTransfer: { files: [file] } });
  expect(screen.getByText('rules.md')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Find decisions and patterns' }));
}

describe('countLabel', () => {
  it('uses the words for what is selected', () => {
    expect(countLabel(['ADVISORY', 'ADVISORY'])).toBe('2 patterns');
    expect(countLabel(['BLOCKING'])).toBe('1 decision');
    expect(countLabel(['BLOCKING', 'ADVISORY', 'BLOCKING'])).toBe('2 decisions and 1 pattern');
  });
});

describe('ImportDecisionsDialog', () => {
  it('keeps the file input reachable by keyboard', () => {
    openDialog();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.className).toContain('sr-only');
    expect(input.className).not.toContain('hidden');
  });

  it('takes a dropped file, and says "patterns" when saving patterns', () => {
    openDialog();
    extractOne();
    expect(extract).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save 1 pattern' })).toBeTruthy();
  });

  it('asks before Esc throws the extracted candidates away', () => {
    const onOpenChange = openDialog();
    extractOne();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.getByText('Discard the extracted candidates?')).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByText('Keep files under 300 lines')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    // Back to the file step, still open.
    expect(screen.getByRole('button', { name: 'Find decisions and patterns' })).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
