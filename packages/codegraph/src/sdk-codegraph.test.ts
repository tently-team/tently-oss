import { describe, expect, it, vi } from 'vitest';
import { CodeGraphError } from './errors.js';
import { SdkCodeGraph } from './sdk-codegraph.js';
import type { TsCallerHit, TsDeclaration, TsResolver } from './ts-resolver.js';

/**
 * These drive `SdkCodeGraph` over a FAKE SDK, so they run anywhere — no native
 * bundle, no database, no indexed repo. The shapes mirror what the real SDK
 * returns (verified in-process against a Next.js dashboard repo we test against), including the
 * detail that `getCallers` mixes `file` nodes (reached by `imports` edges) in
 * with real symbol callers.
 */

interface FakeNode {
  id: string;
  kind: string;
  name: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  isExported?: boolean;
}

function node(
  id: string,
  name: string,
  filePath: string,
  kind = 'function',
  extra: Partial<FakeNode> = {},
): FakeNode {
  return {
    id,
    kind,
    name,
    filePath,
    qualifiedName: name,
    language: 'typescript',
    startLine: 1,
    endLine: 2,
    ...extra,
  } as FakeNode;
}

interface FakeOptions {
  /** nodeId -> direct callers (each becomes a `calls` edge). */
  callers?: Record<string, FakeNode[]>;
  callees?: Record<string, FakeNode[]>;
  /** filePath -> nodes in that file. */
  inFile?: Record<string, FakeNode[]>;
  byName?: Record<string, FakeNode[]>;
  searchHits?: FakeNode[];
  path?: Array<{ node: FakeNode; edge: { kind: string } | null }> | null;
  gitOutput?: string;
  gitThrows?: boolean;
  /** Whether `.codegraph/` already exists. Defaults to false — the cold path a
   *  freshly cloned review checkout actually presents. */
  initialized?: boolean;
  /** nodeId -> explicit caller edges (overrides `callers` for that id). */
  callEdges?: Record<string, Array<{ node: FakeNode; kind: string; line?: number }>>;
}

function makeSdk(options: FakeOptions) {
  const closed = { count: 0 };
  const indexAll = vi.fn(async () => ({}));

  const instance = {
    close: () => {
      closed.count += 1;
    },
    indexAll,
    getNode: (id: string) => {
      for (const list of Object.values(options.inFile ?? {})) {
        const hit = list.find((n) => n.id === id);
        if (hit) return hit;
      }
      for (const list of Object.values(options.byName ?? {})) {
        const hit = list.find((n) => n.id === id);
        if (hit) return hit;
      }
      return null;
    },
    getNodesInFile: (filePath: string) => options.inFile?.[filePath] ?? [],
    getNodesByName: (name: string) => options.byName?.[name] ?? [],
    searchNodes: (_q: string, o?: { limit?: number }) =>
      (options.searchHits ?? []).slice(0, o?.limit).map((n, i) => ({ node: n, score: 10 - i })),
    getCallers: (id: string) =>
      options.callEdges?.[id]?.map((e) => ({
        node: e.node,
        edge: { source: e.node.id, target: id, kind: e.kind, line: e.line },
      })) ??
      (options.callers?.[id] ?? []).map((n) => ({
        node: n,
        edge: { source: n.id, target: id, kind: n.kind === 'file' ? 'imports' : 'calls' },
      })),
    getCallees: (id: string) =>
      (options.callees?.[id] ?? []).map((n) => ({
        node: n,
        edge: { source: id, target: n.id, kind: 'calls' },
      })),
    findPath: () => options.path ?? null,
    getDetectedFrameworks: () => ['react'],
  };

  const recreate = vi.fn(async () => {
    if (!options.initialized) {
      throw new Error(`CodeGraph not initialized in ${CWD}. Run init() first.`);
    }
    return instance;
  });
  const init = vi.fn(async () => instance);
  const open = vi.fn(async () => instance);
  const loader = () =>
    ({ recreate, open, init, isInitialized: () => options.initialized === true }) as never;

  const runGit = vi.fn(async () => {
    if (options.gitThrows) throw new Error('not a git repository');
    return options.gitOutput ?? '';
  });

  return { loader, runGit, recreate, init, open, indexAll, closed, instance };
}

const CWD = '/tmp/checkout';

describe('SdkCodeGraph.index', () => {
  /**
   * The cold path is the PRODUCTION path: a review indexes a freshly cloned
   * temp directory that has no `.codegraph/` yet. `recreate` is the rebuild
   * entry point and throws `CodeGraph not initialized … Run init() first` when
   * there is nothing to rebuild, so calling it unconditionally broke every real
   * review. It passed locally only because the test corpora had been
   * initialized by an earlier CLI run — hence this test pins the cold case.
   */
  it('initializes a checkout that has never been indexed', async () => {
    const { loader, runGit, init, recreate, indexAll } = makeSdk({ initialized: false });
    await new SdkCodeGraph({ cwd: CWD, loader, runGit }).index();

    expect(init).toHaveBeenCalledWith(CWD, { index: false });
    expect(recreate).not.toHaveBeenCalled();
    expect(indexAll).toHaveBeenCalledTimes(1);
  });

  it('recreates an already-indexed dir so a reused temp dir inherits no stale graph', async () => {
    const { loader, runGit, init, recreate, indexAll } = makeSdk({ initialized: true });
    await new SdkCodeGraph({ cwd: CWD, loader, runGit }).index();

    expect(recreate).toHaveBeenCalledWith(CWD);
    expect(init).not.toHaveBeenCalled();
    expect(indexAll).toHaveBeenCalledTimes(1);
  });
});

describe('SdkCodeGraph.impact', () => {
  const target = node('fn:1', 'SharedDashboardMetrics', 'src/components/m.tsx');

  it('returns depth-1 callers and drops the file nodes imports edges bring along', async () => {
    const { loader, runGit } = makeSdk({
      byName: { SharedDashboardMetrics: [target] },
      callers: {
        'fn:1': [
          node('fn:2', 'CampaignsPage', 'src/app/campaigns/page.tsx'),
          node('file:1', 'page.tsx', 'src/app/campaigns/page.tsx', 'file'),
        ],
      },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.impact({ name: 'SharedDashboardMetrics', direction: 'upstream' });

    expect(result.impacted.map((i) => i.symbol.name)).toEqual(['CampaignsPage']);
    expect(result.impacted[0]?.depth).toBe(1);
    expect(result.impacted[0]?.relationType).toBe('CALLS');
    expect(result.direction).toBe('upstream');
    // Never claims exactness — edges are heuristic.
    expect(result.epistemic).toBe('APPROXIMATE');
    expect(result.boundaries.length).toBeGreaterThan(0);
  });

  it('assigns true depths when expanding more than one level', async () => {
    const { loader, runGit } = makeSdk({
      byName: { a: [node('a', 'a', 'a.ts')] },
      callers: {
        a: [node('b', 'b', 'b.ts')],
        b: [node('c', 'c', 'c.ts')],
      },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.impact({ name: 'a', direction: 'upstream', maxDepth: 2 });

    expect(result.impacted.map((i) => [i.symbol.name, i.depth])).toEqual([
      ['b', 1],
      ['c', 2],
    ]);
  });

  it('does not revisit a node reachable by two paths', async () => {
    const { loader, runGit } = makeSdk({
      byName: { a: [node('a', 'a', 'a.ts')] },
      callers: {
        a: [node('b', 'b', 'b.ts'), node('c', 'c', 'c.ts')],
        b: [node('d', 'd', 'd.ts')],
        c: [node('d', 'd', 'd.ts')],
      },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.impact({ name: 'a', maxDepth: 3 });

    expect(result.impacted.map((i) => i.symbol.name)).toEqual(['b', 'c', 'd']);
  });

  it('follows callees for a downstream query', async () => {
    const { loader, runGit } = makeSdk({
      byName: { a: [node('a', 'a', 'a.ts')] },
      callees: { a: [node('b', 'b', 'b.ts')] },
      callers: { a: [node('z', 'z', 'z.ts')] },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.impact({ name: 'a', direction: 'downstream' });

    expect(result.impacted.map((i) => i.symbol.name)).toEqual(['b']);
  });

  it('prefers the definition in the requested file when a name is ambiguous', async () => {
    const wanted = node('fn:web', 'handler', 'apps/web/src/h.ts');
    const { loader, runGit } = makeSdk({
      byName: { handler: [node('fn:api', 'handler', 'apps/api/src/h.ts'), wanted] },
      callers: { 'fn:web': [node('fn:caller', 'caller', 'apps/web/src/c.ts')] },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.impact({ name: 'handler', filePath: 'apps/web/src/h.ts' });

    expect(result.target.uid).toBe('fn:web');
    expect(result.impacted.map((i) => i.symbol.name)).toEqual(['caller']);
  });

  it('throws a CodeGraphError for a symbol that is not in the graph', async () => {
    const { loader, runGit } = makeSdk({});
    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });

    await expect(graph.impact({ name: 'nope' })).rejects.toBeInstanceOf(CodeGraphError);
    await expect(graph.impact({})).rejects.toBeInstanceOf(CodeGraphError);
  });
});

describe('SdkCodeGraph.detectChanges', () => {
  /**
   * The shape of a Next.js dashboard PR we test against, and the reason this is scoped to
   * hunks rather than whole files: the changed file also holds several unchanged
   * local helpers that sort ahead of the export in graph order. Returning all of
   * them buries the one symbol whose change can break another file, and the
   * consumer's per-path cap then truncates it away — which is precisely how the
   * broken caller went unreported before.
   */
  it('scopes changed symbols to the diff hunks, not the whole file', async () => {
    const { loader, runGit } = makeSdk({
      gitOutput: [
        'diff --git a/src/m.tsx b/src/m.tsx',
        '--- a/src/m.tsx',
        '+++ b/src/m.tsx',
        '@@ -18,3 +18,3 @@',
        '-export function SharedDashboardMetrics({ placement }) {',
        '+export function SharedDashboardMetrics({ placement, scope }) {',
        '',
      ].join('\n'),
      inFile: {
        'src/m.tsx': [
          node('t', 'DashboardData', 'src/m.tsx', 'type_alias', { startLine: 5, endLine: 9 }),
          node('c', 'copy', 'src/m.tsx', 'constant', { startLine: 11, endLine: 16 }),
          node('s', 'SharedDashboardMetrics', 'src/m.tsx', 'function', {
            startLine: 18,
            endLine: 30,
            isExported: true,
          }),
        ],
      },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.detectChanges('main');

    expect(runGit).toHaveBeenCalledWith(['diff', '--unified=0', '--no-color', 'main', '--'], CWD);
    expect(result.changedSymbols.map((c) => c.symbol.name)).toEqual(['SharedDashboardMetrics']);
    expect(result.changedSymbols[0]).toEqual(
      expect.objectContaining({ changeKind: 'MODIFIED', exported: true }),
    );
  });

  it('includes every symbol of a newly added file and marks them ADDED', async () => {
    const { loader, runGit } = makeSdk({
      gitOutput: [
        'diff --git a/src/new.ts b/src/new.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/new.ts',
        '@@ -0,0 +1,20 @@',
        '+export function alpha() {}',
        '',
      ].join('\n'),
      inFile: {
        'src/new.ts': [
          node('a', 'alpha', 'src/new.ts', 'function', {
            startLine: 1,
            endLine: 3,
            isExported: true,
          }),
          node('b', 'beta', 'src/new.ts', 'function', { startLine: 10, endLine: 14 }),
        ],
      },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.detectChanges('main');

    expect(result.changedSymbols.map((c) => c.symbol.name)).toEqual(['alpha', 'beta']);
    expect(result.changedSymbols.every((c) => c.changeKind === 'ADDED')).toBe(true);
  });

  it('counts a symbol whose body merely spans a hunk', async () => {
    const { loader, runGit } = makeSdk({
      gitOutput: [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -50 +50 @@',
        '+  changed();',
        '',
      ].join('\n'),
      inFile: {
        'src/a.ts': [
          node('outer', 'outer', 'src/a.ts', 'function', { startLine: 40, endLine: 60 }),
          node('other', 'other', 'src/a.ts', 'function', { startLine: 70, endLine: 80 }),
        ],
      },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.detectChanges('main');

    expect(result.changedSymbols.map((c) => c.symbol.name)).toEqual(['outer']);
  });

  it('skips a deleted file and takes the new path of a rename', async () => {
    const { loader, runGit } = makeSdk({
      gitOutput: [
        'diff --git a/src/gone.ts b/src/gone.ts',
        'deleted file mode 100644',
        '--- a/src/gone.ts',
        '+++ /dev/null',
        '@@ -1,5 +0,0 @@',
        'diff --git a/src/old.ts b/src/new.ts',
        'similarity index 90%',
        '--- a/src/old.ts',
        '+++ b/src/new.ts',
        '@@ -1,2 +1,2 @@',
        '+const renamedBody = 1;',
        '',
      ].join('\n'),
      inFile: {
        'src/gone.ts': [node('g', 'gone', 'src/gone.ts', 'function', { startLine: 1, endLine: 5 })],
        'src/new.ts': [
          node('n', 'renamed', 'src/new.ts', 'function', { startLine: 1, endLine: 2 }),
        ],
      },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.detectChanges('main');

    expect(result.changedSymbols.map((c) => c.symbol.name)).toEqual(['renamed']);
  });

  it('excludes file and import nodes from the changed set', async () => {
    const { loader, runGit } = makeSdk({
      gitOutput: [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,10 +1,10 @@',
        '+changed',
        '',
      ].join('\n'),
      inFile: {
        'src/a.ts': [
          node('f', 'a.ts', 'src/a.ts', 'file', { startLine: 1, endLine: 10 }),
          node('i', 'react', 'src/a.ts', 'import', { startLine: 1, endLine: 1 }),
          node('s', 'realSymbol', 'src/a.ts', 'function', { startLine: 3, endLine: 8 }),
        ],
      },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.detectChanges('main');

    expect(result.changedSymbols.map((c) => c.symbol.name)).toEqual(['realSymbol']);
  });

  it('surfaces a git failure as a CodeGraphError', async () => {
    const { loader, runGit } = makeSdk({ gitThrows: true });
    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });

    await expect(graph.detectChanges('main')).rejects.toBeInstanceOf(CodeGraphError);
  });
});

describe('SdkCodeGraph.symbolContext / trace / search', () => {
  it('returns direct callers and callees', async () => {
    const { loader, runGit } = makeSdk({
      byName: { a: [node('a', 'a', 'a.ts')] },
      callers: { a: [node('up', 'up', 'up.ts'), node('f', 'a.ts', 'a.ts', 'file')] },
      callees: { a: [node('down', 'down', 'down.ts')] },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const ctx = await graph.symbolContext({ name: 'a' });

    expect(ctx.callers.map((c) => c.symbol.name)).toEqual(['up']);
    expect(ctx.callees.map((c) => c.symbol.name)).toEqual(['down']);
    expect(ctx.processes).toEqual([]);
  });

  it('reports a found path with relation types, and no path honestly', async () => {
    const hops = [
      { node: node('a', 'a', 'a.ts'), edge: null },
      { node: node('b', 'b', 'b.ts'), edge: { kind: 'calls' } },
    ];
    const found = makeSdk({
      byName: { a: [node('a', 'a', 'a.ts')], b: [node('b', 'b', 'b.ts')] },
      path: hops,
    });
    const graph = new SdkCodeGraph({ cwd: CWD, loader: found.loader, runGit: found.runGit });
    const result = await graph.trace({ name: 'a' }, { name: 'b' });

    expect(result.found).toBe(true);
    expect(result.hops.map((h) => h.symbol.name)).toEqual(['a', 'b']);
    expect(result.hops[1]?.relationType).toBe('CALLS');

    const none = makeSdk({
      byName: { a: [node('a', 'a', 'a.ts')], b: [node('b', 'b', 'b.ts')] },
      path: null,
    });
    const graph2 = new SdkCodeGraph({ cwd: CWD, loader: none.loader, runGit: none.runGit });
    const missing = await graph2.trace({ name: 'a' }, { name: 'b' });

    expect(missing.found).toBe(false);
    expect(missing.hops).toEqual([]);
  });

  /**
   * The adapter issues a bare path for any file outside the diff. The text
   * index answers that with the file's own node, which is useless as an impact
   * target — so a path is resolved from the file index instead.
   */
  it('resolves a path-shaped query to symbols in that file, callable and exported first', async () => {
    const { loader, runGit } = makeSdk({
      inFile: {
        'src/app/campaigns/page.tsx': [
          node('f', 'page.tsx', 'src/app/campaigns/page.tsx', 'file'),
          node('i', '@/lib/prisma', 'src/app/campaigns/page.tsx', 'import'),
          node('d', 'dynamic', 'src/app/campaigns/page.tsx', 'constant', { isExported: true }),
          node('c', 'CampaignsPage', 'src/app/campaigns/page.tsx', 'function', {
            isExported: true,
          }),
          node('r', '/campaigns', 'src/app/campaigns/page.tsx', 'route'),
          node('m', 'Metric', 'src/app/campaigns/page.tsx', 'function'),
        ],
      },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.search('src/app/campaigns/page.tsx');
    const names = result.results.map((r) => r.symbol?.name);

    // Not symbols; an impact query against either yields nothing.
    expect(names).not.toContain('page.tsx');
    expect(names).not.toContain('@/lib/prisma');
    expect(names).toEqual(['CampaignsPage', 'Metric', 'dynamic', '/campaigns']);
  });

  it('tolerates a leading ./ on a path query', async () => {
    const { loader, runGit } = makeSdk({
      inFile: { 'src/a.ts': [node('s', 'alpha', 'src/a.ts')] },
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.search('./src/a.ts');

    expect(result.results.map((r) => r.symbol?.name)).toEqual(['alpha']);
  });

  it('still text-searches a non-path query, dropping file nodes', async () => {
    const { loader, runGit } = makeSdk({
      searchHits: [
        node('f', 'thing.ts', 'src/thing.ts', 'file'),
        node('s', 'doThing', 'src/thing.ts'),
      ],
    });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.search('doThing');

    expect(result.results.map((r) => r.symbol?.name)).toEqual(['doThing']);
  });

  it('caps search results and flags truncation', async () => {
    const hits = Array.from({ length: 25 }, (_, i) => node(`n${i}`, `sym${i}`, `f${i}.ts`));
    const { loader, runGit } = makeSdk({ searchHits: hits });

    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });
    const result = await graph.search('sym');

    expect(result.results).toHaveLength(20);
    expect(result.truncated).toBe(true);
  });
});

describe('SdkCodeGraph.close', () => {
  it('closes an opened graph once and is safe when nothing was opened', async () => {
    const { loader, runGit, closed } = makeSdk({ byName: { a: [node('a', 'a', 'a.ts')] } });
    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit });

    await graph.close(); // never opened — no-op
    expect(closed.count).toBe(0);

    await graph.impact({ name: 'a' });
    await graph.close();
    await graph.close();
    expect(closed.count).toBe(1);
  });
});

describe('SdkCodeGraph + TypeScript resolver union', () => {
  /** A resolver fake: fixed hits per symbol, fixed declarations per file. */
  function tsFake(
    hits: Record<string, TsCallerHit[]>,
    decls: Record<string, TsDeclaration[]> = {},
  ): TsResolver {
    return {
      resolve: vi.fn(async (symbol: string) => ({ ran: true, hits: hits[symbol] ?? [] })),
      declarationsIn: vi.fn(async (file: string) => decls[file] ?? []),
      close: vi.fn(async () => {}),
    };
  }

  const target = node('fn:t', 'getProcedure', 'src/router.ts');
  const plugin = node('fn:p', 'cssPlugin', 'src/css.ts', 'function', {
    startLine: 10,
    endLine: 200,
  });

  it('adds only the call sites no graph caller encloses', async () => {
    const { loader, runGit } = makeSdk({
      byName: { getProcedure: [target] },
      callers: { 'fn:t': [plugin] },
    });
    const tsResolver = tsFake({
      getProcedure: [
        // Inside cssPlugin's span: the graph already has it, at a coarser name.
        {
          name: 'transform',
          filePath: 'src/css.ts',
          kind: 'Function',
          line: 50,
          startLine: 40,
          endLine: 90,
        },
        // A top-level object's method the engine dropped: a true miss.
        {
          name: 'parse',
          filePath: 'src/handler.ts',
          kind: 'Function',
          line: 7,
          startLine: 5,
          endLine: 9,
        },
      ],
    });
    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit, tsResolver });
    const result = await graph.impact({ name: 'getProcedure', filePath: 'src/router.ts' });
    expect(result.impacted.map((i) => i.symbol.name)).toEqual(['cssPlugin', 'parse']);
  });

  it('falls back to the resolver for a symbol the graph never indexed (a generator)', async () => {
    const { loader, runGit } = makeSdk({});
    const tsResolver = tsFake({
      withPing: [
        {
          name: 'stream',
          filePath: 'src/sse.ts',
          kind: 'Function',
          line: 3,
          startLine: 1,
          endLine: 5,
        },
      ],
    });
    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit, tsResolver });
    const result = await graph.impact({ name: 'withPing', filePath: 'src/ping.ts' });
    expect(result.impacted.map((i) => i.symbol.name)).toEqual(['stream']);
    expect(result.boundaries.join(' ')).toMatch(/no node for withPing/);
  });

  it('still throws for an unknown symbol outside TypeScript', async () => {
    const { loader, runGit } = makeSdk({});
    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit, tsResolver: tsFake({}) });
    await expect(graph.impact({ name: 'x', filePath: 'src/a.py' })).rejects.toThrow(CodeGraphError);
  });

  it('keeps a module-scope call (file node, calls edge) with its line as the span', async () => {
    const file = node('file:t', 'boot.test.ts', 'src/boot.test.ts', 'file');
    const { loader, runGit } = makeSdk({
      byName: { getProcedure: [target] },
      callEdges: {
        'fn:t': [
          { node: file, kind: 'calls', line: 12 },
          { node: file, kind: 'imports', line: 1 },
        ],
      },
    });
    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit, tsResolver: null });
    const result = await graph.impact({ name: 'getProcedure', filePath: 'src/router.ts' });
    expect(result.impacted).toEqual([
      expect.objectContaining({
        symbol: expect.objectContaining({
          name: '(module)',
          kind: 'Module',
          startLine: 12,
          endLine: 12,
        }),
      }),
    ]);
  });

  it('detectChanges adds changed declarations the graph did not index', async () => {
    const { loader, runGit } = makeSdk({
      gitOutput: [
        'diff --git a/src/ping.ts b/src/ping.ts',
        '+++ b/src/ping.ts',
        '@@ -3,1 +3,1 @@',
      ].join('\n'),
      inFile: { 'src/ping.ts': [] },
    });
    const tsResolver = tsFake(
      {},
      {
        'src/ping.ts': [
          { name: 'withPing', kind: 'Function', startLine: 2, endLine: 4, exported: true },
        ],
      },
    );
    const graph = new SdkCodeGraph({ cwd: CWD, loader, runGit, tsResolver });
    const { changedSymbols } = await graph.detectChanges('base');
    expect(changedSymbols).toEqual([
      expect.objectContaining({
        symbol: expect.objectContaining({ name: 'withPing', startLine: 2, endLine: 4 }),
        exported: true,
      }),
    ]);
  });
});
