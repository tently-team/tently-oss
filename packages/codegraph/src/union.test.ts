import type { ImpactResult } from '@repo/core';
import { describe, expect, it } from 'vitest';
import { unionTsCallers } from './union.js';

function baseResult(overrides: Partial<ImpactResult> = {}): ImpactResult {
  return {
    target: { uid: 'Function:src/a.ts:fn', name: 'fn', kind: 'Function', filePath: 'src/a.ts' },
    direction: 'upstream',
    impacted: [],
    risk: 'LOW',
    epistemic: 'EXACT',
    boundaries: [],
    ...overrides,
  };
}

const gnCaller = {
  symbol: {
    uid: 'Function:src/b.ts:caller',
    name: 'caller',
    kind: 'Function',
    filePath: 'src/b.ts',
  },
  depth: 1,
  relationType: 'CALLS',
};

describe('unionTsCallers', () => {
  it('adds only call sites no graph caller encloses — a coarser graph name is not a miss', () => {
    // The graph names the factory (`cssPlugin`, lines 10-200); the TS resolver
    // names the hook inside it (`transform`, line 50) and a genuinely missed
    // caller elsewhere (`parse`, a top-level object method the graph dropped).
    const cssPlugin = {
      symbol: {
        uid: 'f:css',
        name: 'cssPlugin',
        kind: 'Function',
        filePath: 'src/css.ts',
        startLine: 10,
        endLine: 200,
      },
      depth: 1,
      relationType: 'CALLS',
    };
    const union = unionTsCallers(baseResult({ impacted: [cssPlugin] }), {
      ran: true,
      hits: [
        {
          name: 'transform',
          filePath: 'src/css.ts',
          kind: 'Function',
          line: 50,
          startLine: 40,
          endLine: 90,
        },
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
    expect(union.impacted.map((i) => i.symbol.name)).toEqual(['cssPlugin', 'parse']);
    expect(union.impacted[1]?.symbol).toMatchObject({ startLine: 5, endLine: 9 });
  });

  it('appends TS-only callers as depth-1 CALLS edges without touching graph hits', () => {
    const result = baseResult({ impacted: [gnCaller] });
    const union = unionTsCallers(result, {
      ran: true,
      hits: [{ name: 'other', filePath: 'src/c.ts', kind: 'Function' }],
    });

    expect(union.impacted).toHaveLength(2);
    expect(union.impacted[0]).toEqual(gnCaller); // untouched, order preserved
    expect(union.impacted[1]).toMatchObject({
      symbol: { name: 'other', filePath: 'src/c.ts' },
      depth: 1,
      relationType: 'CALLS',
    });
    expect(union.boundaries.at(-1)).toMatch(/added 1 direct caller/);
  });

  it('dedupes a caller the graph already knows, across qualification and depth', () => {
    const deep = { ...gnCaller, depth: 2 };
    const result = baseResult({
      impacted: [deep],
      risk: 'MEDIUM',
    });
    const union = unionTsCallers(result, {
      ran: true,
      // Same edge, qualified name — must not be double-reported.
      hits: [{ name: 'Klass.caller', filePath: 'src/b.ts', kind: 'Method' }],
    });

    expect(union.impacted).toHaveLength(1);
    expect(union.boundaries.at(-1)).toMatch(/corroborated/);
  });

  it('raises LOW risk to MEDIUM when an empty result gains real callers', () => {
    const union = unionTsCallers(baseResult(), {
      ran: true,
      hits: [{ name: 'hidden', filePath: 'src/z.ts', kind: 'Function' }],
    });
    expect(union.risk).toBe('MEDIUM');
  });

  it('keeps the graph result untouched (plus a note) when the resolver did not run', () => {
    const result = baseResult({ impacted: [gnCaller] });
    const union = unionTsCallers(result, { ran: false, hits: [], note: 'no TypeScript sources' });

    expect(union.impacted).toEqual(result.impacted);
    expect(union.risk).toBe('LOW');
    expect(union.boundaries.at(-1)).toMatch(/did not run \(no TypeScript sources\)/);
  });

  it('records corroboration when TS found nothing new', () => {
    const result = baseResult({ impacted: [gnCaller] });
    const union = unionTsCallers(result, {
      ran: true,
      hits: [{ name: 'caller', filePath: 'src/b.ts', kind: 'Function' }],
    });
    expect(union.impacted).toHaveLength(1);
    expect(union.boundaries.at(-1)).toMatch(/corroborated/);
  });
});
