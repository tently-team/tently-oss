import type { Decision, RepoService } from '@/lib/types';
import { describe, expect, it } from 'vitest';
import { OTHER_PATHS, WHOLE_REPO, filterDecisions, sortDecisions, tabFor } from './decisions-view';

const SERVICES: RepoService[] = [
  { key: 'backend', label: 'Backend', description: '', globs: ['apps/api/**'] },
];

function decision(id: string, over: Partial<Decision> = {}): Decision {
  return {
    id,
    repoId: 'r1',
    repo: 'app',
    title: id,
    rationale: '',
    tier: 'MINED',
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

describe('sortDecisions', () => {
  const rows = [
    decision('old', {
      createdAt: '2026-01-01T00:00:00.000Z',
      signals: { ...decision('x').signals, confidence: 0.9 },
    }),
    decision('new', {
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
    }),
    decision('touched', {
      updatedAt: '2026-10-01T00:00:00.000Z',
      signals: { ...decision('x').signals, confidence: 0.7 },
    }),
  ];

  it('orders newest first, by confidence, or by last update', () => {
    expect(sortDecisions(rows, 'newest').map((d) => d.id)).toEqual(['new', 'touched', 'old']);
    expect(sortDecisions(rows, 'confidence').map((d) => d.id)).toEqual(['old', 'touched', 'new']);
    expect(sortDecisions(rows, 'updated').map((d) => d.id)).toEqual(['touched', 'new', 'old']);
  });
});

describe('filterDecisions', () => {
  const rows = [
    decision('wide'),
    decision('api', {
      scope: { includePaths: ['apps/api/src/**'], excludePaths: [], modules: [] },
    }),
    decision('docs', {
      tier: 'MANUAL',
      scope: { includePaths: ['docs/**'], excludePaths: [], modules: [] },
    }),
  ];
  const ids = (f: Parameters<typeof filterDecisions>[1]) =>
    filterDecisions(rows, f, SERVICES).map((d) => d.id);

  it('filters by source (tier)', () => {
    expect(ids({ source: 'MANUAL', service: 'all' })).toEqual(['docs']);
  });

  it('filters by where the rule applies', () => {
    expect(ids({ source: 'all', service: 'backend' })).toEqual(['api']);
    expect(ids({ source: 'all', service: WHOLE_REPO })).toEqual(['wide']);
    expect(ids({ source: 'all', service: OTHER_PATHS })).toEqual(['docs']);
    expect(ids({ source: 'all', service: 'all' })).toEqual(['wide', 'api', 'docs']);
  });
});

describe('tabFor', () => {
  it('maps every status to the tab that lists it', () => {
    expect(tabFor('PROPOSED')).toBe('queue');
    expect(tabFor('ACTIVE')).toBe('active');
    expect(tabFor('REJECTED')).toBe('archive');
    expect(tabFor('ARCHIVED')).toBe('archive');
    expect(tabFor('SUPERSEDED')).toBe('archive');
  });
});
