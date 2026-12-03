import { describe, expect, it } from 'vitest';
import { decisionsToJson, decisionsToMarkdown, exportGroups } from './decision-export';
import type { Decision, RepoService } from './types';

const SERVICES: RepoService[] = [
  { key: 'backend', label: 'Backend', description: '', globs: ['apps/api/**'] },
  { key: 'frontend', label: 'Frontend', description: '', globs: ['apps/web/**'] },
];

function decision(id: string, over: Partial<Decision> = {}): Decision {
  return {
    id,
    repoId: 'r1',
    repo: 'app',
    title: `Rule ${id}`,
    rationale: '',
    tier: 'MINED',
    status: 'ACTIVE',
    enforcement: 'ADVISORY',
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

const ROWS = [
  decision('a', {
    enforcement: 'BLOCKING',
    title: 'No raw SQL',
    rationale: 'Use the repo layer.\nAlways.',
  }),
  decision('b', {
    scope: {
      includePaths: ['apps/api/src/**'],
      excludePaths: ['apps/api/src/legacy/**'],
      modules: [],
    },
  }),
  decision('c', { scope: { includePaths: ['docs/**'], excludePaths: [], modules: [] } }),
  decision('d', {
    scope: { includePaths: ['apps/web/**'], excludePaths: [], modules: [] },
    enforcement: 'BLOCKING',
  }),
];

describe('exportGroups', () => {
  it('groups like the tree: whole repository, then services in manifest order, then the rest', () => {
    expect(
      exportGroups(ROWS, SERVICES).map((g) => [g.heading, g.decisions.map((d) => d.id)]),
    ).toEqual([
      ['Whole repository', ['a']],
      ['Backend', ['b']],
      ['Frontend', ['d']],
      ['Other paths', ['c']],
    ]);
  });
});

describe('decisionsToMarkdown', () => {
  const md = decisionsToMarkdown({
    repo: 'acme/app',
    decisions: ROWS,
    services: SERVICES,
    exportedAt: new Date('2026-10-18T00:00:00Z'),
  });

  it('heads the file with the counts and what each kind means', () => {
    expect(md).toContain('# acme/app: decisions and patterns');
    expect(md).toContain('2 decisions and 2 patterns, all active');
  });

  it('lists each rule under its group and kind, with rationale and scope', () => {
    expect(md).toContain(
      '## Whole repository\n\n### Decisions\n\n- **No raw SQL**\n  Use the repo layer.\n  Always.',
    );
    expect(md).toContain('## Backend\n\n`apps/api/**`\n\n### Patterns\n\n- **Rule b**');
    expect(md).toContain('Applies to `apps/api/src/**` — except `apps/api/src/legacy/**`.');
  });
});

describe('decisionsToJson', () => {
  it('carries every rule with its kind and service', () => {
    const json = JSON.parse(
      decisionsToJson({ repo: 'acme/app', decisions: ROWS, services: SERVICES }),
    ) as { repo: string; decisions: Array<{ id: string; kind: string; service: string | null }> };
    expect(json.repo).toBe('acme/app');
    expect(json.decisions.find((d) => d.id === 'a')).toMatchObject({
      kind: 'decision',
      service: null,
    });
    expect(json.decisions.find((d) => d.id === 'b')).toMatchObject({
      kind: 'pattern',
      service: 'Backend',
    });
  });
});
