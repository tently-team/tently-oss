import type { Decision, RepoService } from '@/lib/types';
import { describe, expect, it } from 'vitest';
import { type ServiceGroup, buildServiceForest, flattenRefs, treeOrder } from './decision-tree';

/** Minimal Decision factory — only the fields the tree builder reads. */
function decision(id: string, includePaths: string[], repo = 'acme'): Decision {
  return {
    id,
    orgId: 'org',
    repoId: 'repo',
    repo,
    title: `Decision ${id}`,
    rationale: '',
    tier: 'EXPLICIT',
    status: 'ACTIVE',
    enforcement: 'ADVISORY',
    scope: { includePaths, excludePaths: [], modules: [] },
    exemplars: [],
    provenance: [],
    signals: {
      confidence: 0.5,
      acceptRate: 0.5,
      reinforcement: 0,
      halfLifeDays: 30,
    },
    version: 1,
    supersedesId: null,
    supersededById: null,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  } as unknown as Decision;
}

const svc = (group: { services: ServiceGroup[] }, name: string): ServiceGroup => {
  const found = group.services.find((s) => s.name === name);
  if (!found) throw new Error(`no service ${name} in [${group.services.map((s) => s.name)}]`);
  return found;
};

const MANIFEST: RepoService[] = [
  { key: 'backend', label: 'Backend', description: '', globs: ['apps/api/**', 'apps/worker/**'] },
  { key: 'frontend', label: 'Frontend', description: '', globs: ['apps/web/**'] },
  { key: 'agent', label: 'Agent', description: '', globs: ['packages/reviewer/**'] },
  { key: 'shared', label: 'Shared', description: '', globs: ['packages/**'] },
];

describe('buildServiceForest — service tier', () => {
  it('groups decisions under the service that owns their paths, in manifest order', () => {
    const [group] = buildServiceForest(
      [
        decision('a', ['apps/api/routes/**']),
        decision('b', ['apps/web/**']),
        decision('c', ['apps/worker/jobs/**']),
        decision('d', ['packages/reviewer/loop.ts']),
        decision('e', ['packages/core/src/**']),
      ],
      MANIFEST,
    );
    // Manifest order preserved; each service present because it caught a decision.
    expect(group!.services.map((s) => s.name)).toEqual(['Backend', 'Frontend', 'Agent', 'Shared']);
    // Backend caught both the api and worker decisions.
    const backend = svc(group!, 'Backend');
    expect(backend.totalCount).toBe(2);
    expect(flattenRefs(backend.children).map((r) => r.decision.id)).toEqual(['a', 'c']);
    // packages/core matches only the broad `shared` service, not `agent`.
    expect(svc(group!, 'Shared').totalCount).toBe(1);
  });

  it('drops services that caught nothing', () => {
    const [group] = buildServiceForest([decision('a', ['apps/api/**'])], MANIFEST);
    expect(group!.services.map((s) => s.key)).toEqual(['backend']);
  });

  it('never groups by raw path prefix — a service key is always a manifest key', () => {
    const [group] = buildServiceForest(
      [decision('a', ['apps/api/routes/x.ts']), decision('b', ['packages/core/scoring/z.ts'])],
      MANIFEST,
    );
    expect(group!.services.map((s) => s.key)).toEqual(['backend', 'shared']);
    // The old path-prefix view surfaced rows like `apps/api` / `packages/core`.
    expect(group!.services.some((s) => s.key.includes('/'))).toBe(false);
  });
});

describe('buildServiceForest — folder sub-tree', () => {
  it('keeps folder nesting inside a service, one node per path segment', () => {
    const [group] = buildServiceForest(
      [decision('a', ['apps/api/routes/x.ts']), decision('b', ['apps/api/lib/y.ts'])],
      MANIFEST,
    );
    const backend = svc(group!, 'Backend');
    const [apps] = backend.children;
    expect(apps!.name).toBe('apps');
    const [api] = apps!.children;
    expect(api!.name).toBe('api');
    expect(api!.children.map((c) => c.name).sort()).toEqual(['lib', 'routes']);
  });

  it('keeps the service collapse key stable as the subtree grows', () => {
    const [pageA] = buildServiceForest([decision('a', ['apps/api/lib/api-key.ts'])], MANIFEST);
    const [pageB] = buildServiceForest(
      [decision('a', ['apps/api/lib/api-key.ts']), decision('b', ['apps/api/routes/x.ts'])],
      MANIFEST,
    );
    expect(svc(pageA!, 'Backend').key).toBe('backend');
    expect(svc(pageB!, 'Backend').key).toBe('backend');
  });
});

describe('buildServiceForest — single anchor (dedup)', () => {
  it('homes a multi-path decision once, at its broadest path', () => {
    const [group] = buildServiceForest(
      [decision('d1', ['apps/api/**', 'apps/worker/handlers/deep.ts'])],
      MANIFEST,
    );
    const backend = svc(group!, 'Backend');
    const refs = flattenRefs(backend.children);
    expect(refs).toHaveLength(1);
    expect(refs[0]!.glob).toBe('apps/api/**');
    expect(refs[0]!.alsoGlobs).toEqual(['apps/worker/handlers/deep.ts']);
  });

  it('counts a multi-path decision once in rolled-up counts', () => {
    const [group] = buildServiceForest(
      [decision('d1', ['apps/api/lib/api-key.ts', 'apps/api/routes/decisions.ts'])],
      MANIFEST,
    );
    expect(group!.totalCount).toBe(1);
    expect(svc(group!, 'Backend').totalCount).toBe(1);
  });

  it('sums distinct decisions across sibling files', () => {
    const [group] = buildServiceForest(
      [decision('d1', ['apps/api/a.ts']), decision('d2', ['apps/api/b.ts'])],
      MANIFEST,
    );
    expect(group!.totalCount).toBe(2);
    expect(svc(group!, 'Backend').totalCount).toBe(2);
  });
});

describe('flattenRefs — default folder-less view', () => {
  it('collects every decision in a service subtree, sorted by anchor glob', () => {
    const [group] = buildServiceForest(
      [
        decision('deep', ['apps/api/routes/v1/handler.ts']),
        decision('mid', ['apps/api/routes/index.ts']),
        decision('shallow', ['apps/api/app.ts']),
      ],
      MANIFEST,
    );
    const flat = flattenRefs(svc(group!, 'Backend').children);
    expect(flat.map((r) => r.decision.id)).toEqual(['shallow', 'mid', 'deep']);
    expect(flat.map((r) => r.glob)).toEqual([
      'apps/api/app.ts',
      'apps/api/routes/index.ts',
      'apps/api/routes/v1/handler.ts',
    ]);
  });
});

describe('buildServiceForest — repo-wide & multi-repo', () => {
  it('routes unscoped and `**` decisions to the repo-wide bucket', () => {
    const [group] = buildServiceForest([decision('d1', []), decision('d2', ['**'])], MANIFEST);
    expect(group!.repoWide).toHaveLength(2);
    expect(group!.services).toHaveLength(0);
    expect(group!.totalCount).toBe(2);
  });

  it('treats a decision as repo-wide when any glob is `**`, listing the rest', () => {
    const [group] = buildServiceForest([decision('d1', ['**', 'apps/api/**'])], MANIFEST);
    expect(group!.repoWide).toHaveLength(1);
    expect(group!.repoWide[0]!.alsoGlobs).toEqual(['apps/api/**']);
    expect(group!.services).toHaveLength(0);
  });

  it('buckets decisions no service claims into Repo-wide', () => {
    const [group] = buildServiceForest(
      [decision('outside', ['docs/adr/0001.md']), decision('matched', ['apps/api/**'])],
      MANIFEST,
    );
    expect(group!.repoWide.map((r) => r.decision.id)).toEqual(['outside']);
    expect(group!.services.map((s) => s.key)).toEqual(['backend']);
    expect(group!.totalCount).toBe(2);
  });

  it('splits decisions into one group per repo', () => {
    const groups = buildServiceForest(
      [decision('d1', ['apps/api/a.ts'], 'repo-a'), decision('d2', ['apps/api/b.ts'], 'repo-b')],
      MANIFEST,
    );
    expect(groups.map((g) => g.repo)).toEqual(['repo-a', 'repo-b']);
  });

  it('puts everything in Repo-wide when the manifest is empty', () => {
    // The page renders List rather than this view in that state, but the builder
    // must still degrade without inventing a path-prefix tier.
    const [group] = buildServiceForest([decision('a', ['apps/api/**'])], []);
    expect(group!.services).toHaveLength(0);
    expect(group!.repoWide).toHaveLength(1);
  });
});

describe('treeOrder — what previous/next steps through', () => {
  it('runs Repo-wide first, then each service in manifest order, flat by path', () => {
    const groups = buildServiceForest(
      [
        decision('web', ['apps/web/**']),
        decision('wide', []),
        decision('api-b', ['apps/api/b/**']),
        decision('api-a', ['apps/api/a/**']),
      ],
      MANIFEST,
    );
    expect(treeOrder(groups, new Set())).toEqual(['wide', 'api-a', 'api-b', 'web']);
  });

  it('follows the folder tree (folders first) when a service shows its folders', () => {
    const groups = buildServiceForest(
      [decision('file', ['apps/api/zeta.ts']), decision('folder', ['apps/api/zeta/**'])],
      MANIFEST,
    );
    // Flat, by path: the file sorts first. As folders: the folder comes first.
    expect(treeOrder(groups, new Set())).toEqual(['file', 'folder']);
    expect(treeOrder(groups, new Set(['svc:acme:backend']))).toEqual(['folder', 'file']);
  });
});
