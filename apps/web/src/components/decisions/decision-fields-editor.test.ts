import type { RepoService } from '@/lib/types';
import { describe, expect, it } from 'vitest';
import {
  cleanDecisionInput,
  cleanExemplars,
  cleanScope,
  currentServiceKey,
} from './decision-fields-editor';

const MANIFEST: RepoService[] = [
  { key: 'backend', label: 'Backend', description: '', globs: ['apps/api/**', 'apps/worker/**'] },
  { key: 'frontend', label: 'Frontend', description: '', globs: ['apps/web/**'] },
];

describe('currentServiceKey — what the Service picker shows', () => {
  it('reads an empty scope as Repo-wide, not "Custom paths…"', () => {
    // Every imported decision starts here, so the control has to be able to say so.
    expect(currentServiceKey([], MANIFEST)).toBe('__repo_wide__');
  });

  it('selects the service whose globs the scope was filled from', () => {
    expect(currentServiceKey(['apps/api/**', 'apps/worker/**'], MANIFEST)).toBe('backend');
  });

  it('still selects the service when the paths were hand-narrowed', () => {
    expect(currentServiceKey(['apps/api/src/routes/**'], MANIFEST)).toBe('backend');
  });

  it('falls back to Custom only when no service claims the paths', () => {
    expect(currentServiceKey(['docs/**'], MANIFEST)).toBe('__custom__');
  });

  it('treats a bare ** as repo-wide rather than custom', () => {
    expect(currentServiceKey(['**'], MANIFEST)).toBe('__repo_wide__');
  });
});

describe('saving trims and drops blank rows', () => {
  it('drops an untouched "Add path" row and trims the rest', () => {
    expect(
      cleanScope({ includePaths: [' apps/api/** ', ''], excludePaths: ['  '], modules: ['m '] }),
    ).toEqual({ includePaths: ['apps/api/**'], excludePaths: [], modules: ['m'] });
  });

  it('drops an exemplar with no path, and empty symbol/note', () => {
    expect(
      cleanExemplars([{ path: '' }, { path: ' src/a.ts ', symbol: ' ', note: ' copy this ' }]),
    ).toEqual([{ path: 'src/a.ts', note: 'copy this' }]);
  });

  it('trims the title of a create input', () => {
    const input = cleanDecisionInput({
      title: '  Use pnpm  ',
      rationale: '',
      tier: 'MANUAL',
      enforcement: 'ADVISORY',
      scope: { includePaths: [''], excludePaths: [], modules: [] },
      exemplars: [],
      provenance: [],
    });
    expect(input.title).toBe('Use pnpm');
    expect(input.scope.includePaths).toEqual([]);
  });
});
