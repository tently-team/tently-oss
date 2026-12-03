import { describe, expect, it } from 'vitest';
import type {
  CodeGraphPort,
  DecisionSearchResult,
  DecisionStorePort,
  ImpactZone,
  WorkspaceFile,
  WorkspacePort,
} from './ports.js';
import { ReviewContext, symbolIdentifier } from './review-context.js';
import { succeeded } from './tools/base.js';
import { ImpactZoneTool } from './tools/impact-zone.js';
import {
  MAX_FILE_CHARS,
  MAX_REQUESTED_LINES,
  ReadFileContextTool,
} from './tools/read-file-context.js';
import { ReportFindingTool, quoteInDiff } from './tools/report-finding.js';
import { SearchDecisionsTool } from './tools/search-decisions.js';

describe('SearchDecisionsTool', () => {
  const rows: DecisionSearchResult[] = [
    {
      id: 'dec-1',
      title: 'Use UTC',
      source: 'docs/adr/1.md',
      tier: 'explicit',
      body: 'x'.repeat(2000),
      distance: 0.1,
    },
  ];
  const store: DecisionStorePort = {
    async searchSimilar() {
      return rows;
    },
  };

  it('returns mapped rows with the body truncated past the cap', async () => {
    const result = await new SearchDecisionsTool(store).invoke({ query: 'timestamps' });
    expect(succeeded(result)).toBe(true);
    const returned = result.data.results as Record<string, unknown>[];
    expect(returned).toHaveLength(1);
    expect(returned[0]).toMatchObject({
      id: 'dec-1',
      title: 'Use UTC',
      source: 'docs/adr/1.md',
      tier: 'explicit',
      distance: 0.1,
    });
    expect(returned[0].body as string).toContain('... [truncated]');
    expect((returned[0].body as string).length).toBeLessThan(2000);
  });

  it('rejects an invalid tier', async () => {
    const result = await new SearchDecisionsTool(store).invoke({ query: 'q', tier: 'bogus' });
    expect(succeeded(result)).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('rejects a missing query', async () => {
    const result = await new SearchDecisionsTool(store).invoke({});
    expect(succeeded(result)).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

describe('ImpactZoneTool', () => {
  const zone: ImpactZone = {
    changed: [{ name: 'foo', filePath: 'a.ts' }],
    neighbors: [{ name: 'bar', filePath: 'b.ts', depth: 1 }],
    fileCount: 2,
  };
  const graph: CodeGraphPort = {
    async impactZone() {
      return zone;
    },
  };

  it('returns changed / neighbors / file_count', async () => {
    const result = await new ImpactZoneTool(graph).invoke({ paths: ['a.ts'] });
    expect(succeeded(result)).toBe(true);
    expect(result.data.changed).toEqual(zone.changed);
    expect(result.data.neighbors).toEqual(zone.neighbors);
    expect(result.data.file_count).toBe(2);
  });

  it('rejects missing paths', async () => {
    const result = await new ImpactZoneTool(graph).invoke({});
    expect(succeeded(result)).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('returns an error ToolResult when the port throws', async () => {
    const throwing: CodeGraphPort = {
      async impactZone() {
        throw new Error('graph down');
      },
    };
    const result = await new ImpactZoneTool(throwing).invoke({ paths: ['a.ts'] });
    expect(succeeded(result)).toBe(false);
    expect(result.error).toBe('graph down');
  });
});

describe('ReadFileContextTool', () => {
  function ws(file: WorkspaceFile): WorkspacePort {
    return {
      async readFile() {
        return file;
      },
    };
  }

  it('reads the version before the PR when asked', async () => {
    const asked: Array<{ old?: boolean } | undefined> = [];
    const versions: WorkspacePort = {
      async readFile(_path, opts) {
        asked.push(opts);
        return { exists: true, text: opts?.old ? 'old body' : 'new body' };
      },
    };
    const tool = new ReadFileContextTool(versions);
    const old = await tool.invoke({ path: 'src/app.ts', version: 'old' });
    const cur = await tool.invoke({ path: 'src/app.ts' });
    expect(old.data.content).toBe('1\told body');
    expect(old.summary).toContain('before this PR');
    expect(cur.data.content).toBe('1\tnew body');
    expect(asked).toEqual([{ old: true }, undefined]);
  });

  it('returns 1-based line-numbered content', async () => {
    const result = await new ReadFileContextTool(ws({ exists: true, text: 'a\nb\nc' })).invoke({
      path: 'src/app.ts',
    });
    expect(succeeded(result)).toBe(true);
    expect(result.data.content).toBe('1\ta\n2\tb\n3\tc');
    expect(result.data.lines_total).toBe(3);
    expect(result.data.truncated).toBe(false);
  });

  it('caps the requested lines, marks it truncated, and points at the targeted tools', async () => {
    const text = Array.from({ length: MAX_REQUESTED_LINES + 100 }, (_, i) => `L${i}`).join('\n');
    const result = await new ReadFileContextTool(ws({ exists: true, text })).invoke({
      path: 'big.ts',
    });
    expect(result.data.truncated).toBe(true);
    expect((result.data.content as string).split('\n')).toHaveLength(MAX_REQUESTED_LINES);
    expect(result.summary).toContain('read_symbol');
  });

  it('caps the characters and marks it truncated', async () => {
    const text = Array.from({ length: 600 }, () => 'y'.repeat(60)).join('\n');
    const result = await new ReadFileContextTool(ws({ exists: true, text })).invoke({
      path: 'wide.ts',
    });
    expect(result.data.truncated).toBe(true);
    expect(result.data.content as string).toMatch(/\.\.\. \[truncated after line \d+\]$/);
    expect((result.data.content as string).length).toBeLessThanOrEqual(MAX_FILE_CHARS + 60);
  });

  it('never sends the same lines twice in one review', async () => {
    const text = Array.from({ length: 50 }, (_, i) => `L${i + 1}`).join('\n');
    const context = new ReviewContext('');
    const tool = new ReadFileContextTool(ws({ exists: true, text }), context);
    await tool.invoke({ path: 'a.ts', line_start: 10, line_end: 20 });
    const again = await tool.invoke({ path: 'a.ts', line_start: 5, line_end: 25 });
    expect(again.data.content).toBe(
      [
        ...Array.from({ length: 5 }, (_, i) => `${i + 5}\tL${i + 5}`),
        '... [lines 10-20 shown earlier]',
        ...Array.from({ length: 5 }, (_, i) => `${i + 21}\tL${i + 21}`),
      ].join('\n'),
    );
    const third = await tool.invoke({ path: 'a.ts', line_start: 12, line_end: 18 });
    expect(third.data.already_shown).toBe(true);
    // The old version of the same file is a different text.
    const old = await tool.invoke({ path: 'a.ts', line_start: 12, line_end: 18, version: 'old' });
    expect(old.data.already_shown).toBeUndefined();
  });

  it('reports a non-existent file with exists:false', async () => {
    const result = await new ReadFileContextTool(ws({ exists: false })).invoke({ path: 'gone.ts' });
    expect(succeeded(result)).toBe(true);
    expect(result.data.exists).toBe(false);
  });

  it('returns an error ToolResult when readFile throws', async () => {
    const throwing: WorkspacePort = {
      async readFile() {
        throw new Error('disk error');
      },
    };
    const result = await new ReadFileContextTool(throwing).invoke({ path: 'x.ts' });
    expect(succeeded(result)).toBe(false);
    expect(result.error).toBe('disk error');
  });

  it('rejects a missing path', async () => {
    const result = await new ReadFileContextTool(ws({ exists: false })).invoke({});
    expect(succeeded(result)).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

describe('ReportFindingTool', () => {
  const validArgs = {
    decision_id: 'dec-1',
    decision_title: 'Use UTC',
    decision_source: 'docs/adr/1.md',
    confidence: 0.9,
    explanation: 'The diff switches away from UTC.',
    quoted_diff: '- utc\n+ local',
    quoted_decision: 'Persist in UTC.',
    severity: 'high',
  };

  it('records a Finding (camelCase mapped) and returns success', async () => {
    const tool = new ReportFindingTool();
    const result = await tool.invoke({ ...validArgs });
    expect(succeeded(result)).toBe(true);
    expect(tool.findings).toHaveLength(1);
    expect(tool.findings[0]).toEqual({
      category: 'DRIFT',
      decisionId: 'dec-1',
      decisionTitle: 'Use UTC',
      decisionSource: 'docs/adr/1.md',
      impactedSymbols: [],
      severity: 'high',
      confidence: 0.9,
      explanation: 'The diff switches away from UTC.',
      quotedDiff: '- utc\n+ local',
      quotedDecision: 'Persist in UTC.',
    });
  });

  it('rejects a missing required field and records nothing', async () => {
    const tool = new ReportFindingTool();
    const { explanation, ...missing } = validArgs;
    const result = await tool.invoke(missing);
    expect(succeeded(result)).toBe(false);
    expect(tool.findings).toHaveLength(0);
  });

  it('rejects an out-of-range confidence and records nothing', async () => {
    const tool = new ReportFindingTool();
    const result = await tool.invoke({ ...validArgs, confidence: 1.5 });
    expect(succeeded(result)).toBe(false);
    expect(tool.findings).toHaveLength(0);
  });

  it('falls back to medium for an unknown severity', async () => {
    const tool = new ReportFindingTool();
    await tool.invoke({ ...validArgs, severity: 'critical' });
    expect(tool.findings[0].severity).toBe('medium');
  });

  const DIFF = [
    'diff --git a/src/list.ts b/src/list.ts',
    '@@ -1,3 +1,3 @@',
    ' export function first(items: string[]) {',
    '-  return items.length > 0 ? items[0] : undefined',
    '+  return items[0].trim()',
    ' }',
  ].join('\n');
  const regression = {
    category: 'REGRESSION',
    confidence: 0.45,
    explanation: 'An empty list now throws.',
    input: 'first([])',
    old_behavior: 'returned undefined',
    new_behavior: 'throws TypeError reading trim of undefined',
    quoted_diff: '+  return items[0].trim()',
    impacted_symbols: ['first'],
  };

  it('records a REGRESSION with its evidence when the quote comes from the diff', async () => {
    const tool = new ReportFindingTool({ diff: DIFF });
    const result = await tool.invoke(regression);
    expect(succeeded(result)).toBe(true);
    expect(tool.findings[0]).toMatchObject({
      category: 'REGRESSION',
      input: 'first([])',
      oldBehavior: 'returned undefined',
      newBehavior: 'throws TypeError reading trim of undefined',
    });
  });

  it('rejects a REGRESSION whose quote is not in the diff', async () => {
    const tool = new ReportFindingTool({ diff: DIFF });
    const result = await tool.invoke({
      ...regression,
      quoted_diff: '+  return items.at(-1).trim()',
    });
    expect(succeeded(result)).toBe(false);
    expect(result.error).toContain('copied exactly from the diff');
    expect(tool.findings).toHaveLength(0);
  });

  it('rejects a REGRESSION without its input and old/new behaviour', async () => {
    const tool = new ReportFindingTool({ diff: DIFF });
    const { input, old_behavior, ...missing } = regression;
    const result = await tool.invoke(missing);
    expect(succeeded(result)).toBe(false);
    expect(result.error).toContain('require input');
    expect(result.error).toContain('require old_behavior');
    expect(tool.findings).toHaveLength(0);
  });
});

describe('quoteInDiff', () => {
  const diff = '@@ -1 +1 @@\n-const a = parse(value)\n+const a = parse(value, { strict: true })';

  it('matches quoted lines regardless of markers and spacing', () => {
    expect(quoteInDiff('const a  = parse(value, { strict: true })', diff)).toBe(true);
    expect(quoteInDiff('-const a = parse(value)', diff)).toBe(true);
  });

  it('refuses a quote the diff does not contain', () => {
    expect(quoteInDiff('const b = parse(other, { strict: false })', diff)).toBe(false);
  });

  it('refuses a quote made only of short fragments', () => {
    expect(quoteInDiff('}', diff)).toBe(false);
    expect(quoteInDiff('parse(value)', diff)).toBe(true);
  });
});

describe('ReviewContext', () => {
  it('names the identifier a reported symbol points at, and skips descriptions', () => {
    expect(symbolIdentifier('src/a.ts:resolve')).toBe('resolve');
    expect(symbolIdentifier('Server.listen()')).toBe('listen');
    expect(symbolIdentifier('src/a.ts#L10')).toBe('L10');
    expect(symbolIdentifier('createServer')).toBe('createServer');
    expect(symbolIdentifier('callers that pass a URL')).toBeUndefined();
    expect(symbolIdentifier('src/pages/index.tsx')).toBeUndefined();
  });

  it('knows code it was shown as whole words: the diff, reads, the changed symbols', () => {
    const ctx = new ReviewContext('+const t = localNow()');
    expect(ctx.saw('localNow')).toBe(true);
    expect(ctx.saw('Now')).toBe(false);
    expect(ctx.saw('$scope')).toBe(false);
    ctx.addCode('function $scope() {}');
    expect(ctx.saw('$scope')).toBe(true);
    ctx.addZone(
      {
        changed: [{ name: 'save', filePath: 'src/a.ts' }],
        neighbors: [{ name: 'caller', filePath: 'src/b.ts' }],
        fileCount: 2,
      },
      true,
    );
    expect(ctx.saw('save')).toBe(true);
    expect(ctx.saw('caller')).toBe(false);
  });
});
