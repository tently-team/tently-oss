import type {
  ChangedSymbolsResult,
  CodeGraph,
  ImpactQuery,
  ImpactResult,
  SymbolSearchResult,
} from '@repo/core';
import { describe, expect, it, vi } from 'vitest';
import { CodeGraphAdapter, budgeted, samePath } from './codegraph-adapter.js';

const MERGE_BASE = '89b8bb664554a11d32226ef5d93fc7653bc100d9';

function graphSymbol(name: string, filePath: string, kind = 'Function') {
  return { uid: `${kind}:${filePath}:${name}`, name, kind, filePath };
}

interface FakeGraphOptions {
  /** Symbols `detectChanges` reports for the diff. */
  changed?: Array<{ name: string; filePath: string; kind?: string }>;
  /** Ranked hits `search` returns, in order, for ANY query. */
  searchResults?: Array<{ name: string; filePath?: string; startLine?: number; endLine?: number }>;
  /** Upstream callers `impact` returns, keyed by target symbol name. */
  callersBySymbol?: Record<string, Array<{ name: string; filePath: string }>>;
  detectChangesThrows?: boolean;
  searchThrows?: boolean;
  /** Symbol names whose `impact` call should throw. */
  impactThrowsFor?: string[];
}

function makeGraph(options: FakeGraphOptions) {
  const search = vi.fn(async (): Promise<SymbolSearchResult> => {
    if (options.searchThrows) throw new Error('search unavailable');
    return {
      results: (options.searchResults ?? []).map((s) => ({
        symbol: {
          uid: `Function:${s.filePath ?? ''}:${s.name}`,
          name: s.name,
          kind: 'Function',
          ...(s.filePath ? { filePath: s.filePath } : {}),
          ...(s.startLine !== undefined ? { startLine: s.startLine, endLine: s.endLine } : {}),
        },
      })),
      truncated: false,
    };
  });

  const detectChanges = vi.fn(async (): Promise<ChangedSymbolsResult> => {
    if (options.detectChangesThrows) throw new Error('mcp server down');
    return {
      changedSymbols: (options.changed ?? []).map((c) => ({
        symbol: graphSymbol(c.name, c.filePath, c.kind),
        changeKind: 'MODIFIED' as const,
        exported: false,
      })),
      affectedProcesses: [],
      risk: 'HIGH' as const,
      truncated: false,
    };
  });

  const impact = vi.fn(async (query: ImpactQuery): Promise<ImpactResult> => {
    const name = query.name ?? '';
    if (options.impactThrowsFor?.includes(name)) throw new Error('impact failed');
    return {
      target: graphSymbol(name, query.filePath ?? ''),
      direction: 'upstream',
      impacted: (options.callersBySymbol?.[name] ?? []).map((c) => ({
        symbol: graphSymbol(c.name, c.filePath),
        depth: 1,
        relationType: 'CALLS',
      })),
      risk: 'HIGH',
      epistemic: 'EXACT',
      boundaries: [],
    };
  });

  const graph = {
    search,
    detectChanges,
    impact,
    symbolContext: vi.fn(),
    trace: vi.fn(),
  } as unknown as CodeGraph;

  return { graph, search, detectChanges, impact };
}

describe('CodeGraphAdapter.impactZone', () => {
  /**
   * The regression this adapter was rewritten for, taken from
   * a Next.js dashboard PR we test against: the PR changed `SharedDashboardMetrics` and left
   * `CampaignsPage` calling it without the now-required `scope` prop. A fuzzy
   * `search` on the changed file ranks the component *below* unrelated files, so
   * the old top-3-by-rank strategy never queried impact for it and the broken
   * caller never reached the agent.
   */
  it('resolves a changed file to the symbol the diff changed, not the top search hit', async () => {
    const { graph, search, impact } = makeGraph({
      changed: [
        { name: 'SharedDashboardMetrics', filePath: 'src/components/shared-dashboard-metrics.tsx' },
      ],
      // Verbatim shape of what the real engine ranked first for this path.
      searchResults: [
        {
          name: 'shared-dashboard-metrics.tsx',
          filePath: 'src/components/shared-dashboard-metrics.tsx',
        },
        { name: 'page.tsx', filePath: 'src/app/page.tsx' },
        { name: 'dynamic', filePath: 'src/app/accounts/page.tsx' },
        { name: 'README.md', filePath: 'README.md' },
        { name: 'tsconfig.json', filePath: 'tsconfig.json' },
      ],
      callersBySymbol: {
        SharedDashboardMetrics: [
          { name: 'CampaignsPage', filePath: 'src/app/campaigns/page.tsx' },
          { name: 'Dashboard', filePath: 'src/app/page.tsx' },
        ],
      },
    });

    const adapter = new CodeGraphAdapter(graph, { mergeBase: MERGE_BASE });
    const zone = await adapter.impactZone(['src/components/shared-dashboard-metrics.tsx'], 1);

    expect(zone.changed.map((n) => n.name)).toEqual(['SharedDashboardMetrics']);
    expect(zone.neighbors.map((n) => n.name)).toContain('CampaignsPage');
    expect(impact).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'SharedDashboardMetrics', direction: 'upstream' }),
    );
    // The diff answered it; the fuzzy search must not be consulted at all.
    expect(search).not.toHaveBeenCalled();
  });

  it('builds the diff index once, however many paths are asked about', async () => {
    const { graph, detectChanges } = makeGraph({
      changed: [
        { name: 'alpha', filePath: 'src/a.ts' },
        { name: 'beta', filePath: 'src/b.ts' },
      ],
    });

    const adapter = new CodeGraphAdapter(graph, { mergeBase: MERGE_BASE });
    await adapter.impactZone(['src/a.ts', 'src/b.ts'], 1);
    await adapter.impactZone(['src/a.ts'], 1);

    expect(detectChanges).toHaveBeenCalledTimes(1);
    expect(detectChanges).toHaveBeenCalledWith(MERGE_BASE);
  });

  it('falls back to search for a path outside the diff, keeping only that file', async () => {
    const { graph, search } = makeGraph({
      changed: [{ name: 'alpha', filePath: 'src/a.ts' }],
      searchResults: [
        { name: 'unrelated', filePath: 'src/other.ts' },
        { name: 'realCaller', filePath: 'src/explored.ts' },
        { name: 'README.md', filePath: 'README.md' },
      ],
    });

    const adapter = new CodeGraphAdapter(graph, { mergeBase: MERGE_BASE });
    const zone = await adapter.impactZone(['src/explored.ts'], 1);

    expect(search).toHaveBeenCalledWith('src/explored.ts');
    expect(zone.changed.map((n) => n.name)).toEqual(['realCaller']);
  });

  /** The original bug, as a guard: noise must yield nothing, never a wrong symbol. */
  it('drops search hits it cannot attribute to the requested file', async () => {
    const { graph } = makeGraph({
      searchResults: [
        { name: 'README.md', filePath: 'README.md' },
        { name: 'seed.ts', filePath: 'prisma/seed.ts' },
        { name: 'unattributed' }, // no filePath at all
      ],
    });

    const adapter = new CodeGraphAdapter(graph, { mergeBase: MERGE_BASE });
    const zone = await adapter.impactZone(['src/components/thing.tsx'], 1);

    expect(zone.changed).toEqual([]);
    expect(zone.neighbors).toEqual([]);
  });

  it('degrades to search when detectChanges fails', async () => {
    const { graph, search } = makeGraph({
      detectChangesThrows: true,
      searchResults: [{ name: 'alpha', filePath: 'src/a.ts' }],
      callersBySymbol: { alpha: [{ name: 'caller', filePath: 'src/b.ts' }] },
    });

    const adapter = new CodeGraphAdapter(graph, { mergeBase: MERGE_BASE });
    const zone = await adapter.impactZone(['src/a.ts'], 1);

    expect(search).toHaveBeenCalled();
    expect(zone.changed.map((n) => n.name)).toEqual(['alpha']);
    expect(zone.neighbors.map((n) => n.name)).toEqual(['caller']);
  });

  it('locates a symbol by exact name and line range, optionally in one file', async () => {
    const { graph } = makeGraph({
      searchResults: [
        { name: 'resolve', filePath: 'src/a.ts', startLine: 3, endLine: 9 },
        { name: 'resolveAll', filePath: 'src/a.ts', startLine: 12, endLine: 20 },
        { name: 'resolve', filePath: 'src/b.ts', startLine: 1, endLine: 4 },
        { name: 'resolve', filePath: 'src/c.ts' },
      ],
    });
    const adapter = new CodeGraphAdapter(graph, { mergeBase: MERGE_BASE });
    expect(await adapter.locate('resolve')).toEqual([
      { name: 'resolve', kind: 'Function', filePath: 'src/a.ts', startLine: 3, endLine: 9 },
      { name: 'resolve', kind: 'Function', filePath: 'src/b.ts', startLine: 1, endLine: 4 },
    ]);
    expect((await adapter.locate('resolve', 'src/b.ts')).map((l) => l.filePath)).toEqual([
      'src/b.ts',
    ]);
  });

  it('never calls detectChanges without a merge base', async () => {
    const { graph, detectChanges, search } = makeGraph({
      searchResults: [{ name: 'alpha', filePath: 'src/a.ts' }],
    });

    const adapter = new CodeGraphAdapter(graph);
    const zone = await adapter.impactZone(['src/a.ts'], 1);

    expect(detectChanges).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalled();
    expect(zone.changed.map((n) => n.name)).toEqual(['alpha']);
  });

  it('keeps the zone when one symbol’s impact query throws', async () => {
    const { graph } = makeGraph({
      changed: [
        { name: 'broken', filePath: 'src/a.ts' },
        { name: 'fine', filePath: 'src/a.ts' },
      ],
      impactThrowsFor: ['broken'],
      callersBySymbol: { fine: [{ name: 'caller', filePath: 'src/b.ts' }] },
    });

    const adapter = new CodeGraphAdapter(graph, { mergeBase: MERGE_BASE });
    const zone = await adapter.impactZone(['src/a.ts'], 1);

    expect(zone.changed.map((n) => n.name)).toEqual(['broken', 'fine']);
    expect(zone.neighbors.map((n) => n.name)).toEqual(['caller']);
  });

  it('returns an empty zone rather than throwing when search also fails', async () => {
    const { graph } = makeGraph({ detectChangesThrows: true, searchThrows: true });

    const adapter = new CodeGraphAdapter(graph, { mergeBase: MERGE_BASE });
    await expect(adapter.impactZone(['src/a.ts'], 1)).resolves.toEqual({
      changed: [],
      neighbors: [],
      fileCount: 0,
    });
  });

  it('spends one symbol budget across files: values round-robin, types last', async () => {
    const { graph } = makeGraph({
      changed: [
        // The old per-file cap (3) buried a changed method behind its file's types.
        { name: 'Props', filePath: 'src/a.ts', kind: 'interface' },
        { name: 'Opts', filePath: 'src/a.ts', kind: 'type_alias' },
        { name: 'LIMIT', filePath: 'src/a.ts', kind: 'constant' },
        { name: 'render', filePath: 'src/a.ts', kind: 'method' },
        { name: 'b1', filePath: 'src/b.ts' },
        { name: 'b2', filePath: 'src/b.ts' },
      ],
    });

    const adapter = new CodeGraphAdapter(graph, { mergeBase: MERGE_BASE });
    const zone = await adapter.impactZone(['src/a.ts', 'src/b.ts'], 1);

    expect(zone.changed.map((n) => n.name)).toEqual([
      'LIMIT',
      'b1',
      'render',
      'b2',
      'Props',
      'Opts',
    ]);
  });

  it('caps the symbols looked up across the whole diff', () => {
    const many = Array.from({ length: 5 }, (_, f) =>
      Array.from({ length: 20 }, (_, i) => ({ name: `f${f}s${i}`, filePath: `src/f${f}.ts` })),
    );
    const picked = budgeted(many, 40);
    expect(picked).toHaveLength(40);
    // Round-robin: every file gets 8, none starves.
    for (let f = 0; f < 5; f++) {
      expect(picked.filter((s) => s.filePath === `src/f${f}.ts`)).toHaveLength(8);
    }
  });

  it('dedupes neighbours across symbols and counts distinct files', async () => {
    const { graph } = makeGraph({
      changed: [
        { name: 'alpha', filePath: 'src/a.ts' },
        { name: 'beta', filePath: 'src/a.ts' },
      ],
      callersBySymbol: {
        alpha: [{ name: 'shared', filePath: 'src/c.ts' }],
        beta: [{ name: 'shared', filePath: 'src/c.ts' }],
      },
    });

    const adapter = new CodeGraphAdapter(graph, { mergeBase: MERGE_BASE });
    const zone = await adapter.impactZone(['src/a.ts'], 1);

    expect(zone.neighbors.map((n) => n.name)).toEqual(['shared']);
    expect(zone.fileCount).toBe(2); // src/a.ts + src/c.ts
  });
});

describe('samePath', () => {
  it('matches identical and prefix-qualified paths, and rejects unrelated ones', () => {
    expect(samePath('src/a.ts', 'src/a.ts')).toBe(true);
    expect(samePath('./src/a.ts', 'src/a.ts')).toBe(true);
    expect(samePath('apps/web/src/a.ts', 'src/a.ts')).toBe(true);
    expect(samePath('src/a.ts', 'src/ab.ts')).toBe(false);
    expect(samePath('src/a.ts', undefined)).toBe(false);
    expect(samePath(undefined, 'src/a.ts')).toBe(false);
  });
});
