import { describe, expect, it } from 'vitest';
import {
  type ScriptedTurn,
  makeModel,
  offeredToolNames,
  textTurn,
  toolTurn,
} from './__test-support__/fake-model.js';
import type {
  CodeGraphPort,
  DecisionRankerPort,
  DecisionScore,
  DecisionSearchResult,
  DecisionStorePort,
  ImpactZone,
  WorkspaceFile,
  WorkspacePort,
} from './ports.js';
import { decisionCheck } from './prompts.js';
import {
  AgenticReviewer,
  MAX_DIFF_CHARS,
  MAX_LISTED_CALLERS,
  MAX_SHOWN_DECISIONS,
  buildUserMessage,
  diffPaths,
  renderChangedCode,
} from './reviewer.js';

const DECISION: DecisionSearchResult = {
  id: 'dec-1',
  title: 'Persist timestamps in UTC',
  source: 'docs/adr/1.md',
  tier: 'explicit',
  body: 'All stored timestamps must be UTC.',
  distance: 0.1,
};

class FakeStore implements DecisionStorePort {
  readonly queries: string[] = [];
  constructor(private readonly rows: DecisionSearchResult[] = [DECISION]) {}
  async searchSimilar(query: string): Promise<DecisionSearchResult[]> {
    this.queries.push(query);
    return this.rows;
  }
}

const ZONE: ImpactZone = {
  changed: [{ name: 'save', filePath: 'a.ts' }],
  neighbors: [],
  fileCount: 1,
};

class FakeGraph implements CodeGraphPort {
  readonly calls: { paths: string[]; hops: number }[] = [];
  zone: ImpactZone = ZONE;
  async impactZone(paths: string[], hops: number): Promise<ImpactZone> {
    this.calls.push({ paths, hops });
    return this.zone;
  }
}

class FakeWorkspace implements WorkspacePort {
  readonly reads: string[] = [];
  async readFile(path: string): Promise<WorkspaceFile> {
    this.reads.push(path);
    return { exists: true, text: 'line one\nline two' };
  }
}

const DIFF = '-const t = utcNow()\n+const t = localNow()';

/** A valid `report_finding` payload, at the given confidence. */
function findingArgs(confidence: number, overrides: Record<string, unknown> = {}) {
  return {
    decision_id: 'dec-1',
    decision_title: 'Persist timestamps in UTC',
    decision_source: 'docs/adr/1.md',
    confidence,
    explanation: 'The diff switches storage from UTC to local time.',
    quoted_diff: '+const t = localNow()',
    quoted_decision: 'All stored timestamps must be UTC.',
    severity: 'high',
    ...overrides,
  };
}

describe('AgenticReviewer.review', () => {
  it('runs the loop, records a reported finding, and numbers it', async () => {
    const store = new FakeStore();
    const { model } = makeModel([
      toolTurn('search_decisions', { query: 'timestamps' }),
      toolTurn('report_finding', findingArgs(0.85)),
      textTurn('Reviewed.'),
    ]);

    const { findings, loop } = await new AgenticReviewer({ model, store }).review(DIFF, {
      prTitle: 'Switch to local time',
    });

    // One search up front (the decisions section), then the agent's own.
    expect(store.queries).toHaveLength(2);
    expect(store.queries[1]).toBe('timestamps');
    expect(findings).toHaveLength(1);
    expect(findings[0].findingNumber).toBe(1);
    expect(findings[0].decisionId).toBe('dec-1');
    expect(loop.terminatedByMaxIter).toBe(false);
    expect(loop.toolCallsByName).toEqual({ search_decisions: 1, report_finding: 1 });
  });

  it('drops a malformed finding and keeps only the corrected one', async () => {
    const store = new FakeStore();
    const { model } = makeModel([
      // confidence out of range → tool.invoke rejects → nothing recorded.
      toolTurn('report_finding', findingArgs(1.5)),
      // corrected on the next turn.
      toolTurn('report_finding', findingArgs(0.9)),
      textTurn('done'),
    ]);

    const { findings } = await new AgenticReviewer({ model, store }).review(DIFF);

    expect(findings).toHaveLength(1);
    expect(findings[0].confidence).toBe(0.9);
  });

  it('drops findings below the min-confidence floor', async () => {
    const store = new FakeStore();
    const { model } = makeModel([
      toolTurn('report_finding', findingArgs(0.5, { quoted_diff: 'low' })),
      toolTurn('report_finding', findingArgs(0.9, { quoted_diff: 'high' })),
      textTurn('done'),
    ]);

    const { findings } = await new AgenticReviewer({ model, store }).review(DIFF);

    expect(findings).toHaveLength(1);
    expect(findings[0].confidence).toBe(0.9);
    expect(findings[0].quotedDiff).toBe('high');
  });

  it('caps at max findings, sorted by confidence descending and renumbered', async () => {
    const store = new FakeStore();
    const confidences = [0.7, 0.95, 0.65, 0.8];
    // Distinct quoted diffs so these are genuinely different findings (not dedup'd).
    const script: ScriptedTurn[] = confidences.map((c, i) =>
      toolTurn('report_finding', findingArgs(c, { quoted_diff: `+distinct change ${i}` })),
    );
    script.push(textTurn('done'));
    const { model } = makeModel(script);

    const { findings } = await new AgenticReviewer({ model, store }).review(DIFF);

    expect(findings.map((f) => f.confidence)).toEqual([0.95, 0.8, 0.7]);
    expect(findings.map((f) => f.findingNumber)).toEqual([1, 2, 3]);
  });

  it('deduplicates identical findings (same decision + quoted diff)', async () => {
    const store = new FakeStore();
    // The agent reports the same contradiction twice (as seen in a real run).
    const { model } = makeModel([
      toolTurn('report_finding', findingArgs(0.75)),
      toolTurn('report_finding', findingArgs(0.75)),
      textTurn('done'),
    ]);

    const { findings } = await new AgenticReviewer({ model, store }).review(DIFF);

    expect(findings).toHaveLength(1);
    expect(findings[0].findingNumber).toBe(1);
  });

  it('records a REGRESSION finding (broken caller, no decision required)', async () => {
    const store = new FakeStore();
    const { model } = makeModel([
      toolTurn('report_finding', {
        category: 'REGRESSION',
        confidence: 0.85,
        explanation: 'The campaigns page calls the route without the now-required scope param.',
        input: 'GET /api/campaigns with no scope param',
        old_behavior: 'returned the campaigns',
        new_behavior: 'returns 400',
        quoted_diff: '+const t = localNow()',
        impacted_symbols: ['localNow'],
        severity: 'high',
      }),
      textTurn('done'),
    ]);

    const { findings } = await new AgenticReviewer({ model, store }).review(DIFF);

    expect(findings).toHaveLength(1);
    expect(findings[0].category).toBe('REGRESSION');
    expect(findings[0].decisionId).toBeUndefined();
    expect(findings[0].impactedSymbols).toEqual(['localNow']);
    expect(findings[0].possible).toBeUndefined();
  });

  it('refuses a REGRESSION naming a caller the agent never read, and takes it once read', async () => {
    const regression = {
      category: 'REGRESSION',
      confidence: 0.85,
      explanation: 'CampaignsPage formats the time as UTC.',
      input: 'a save at 23:30 in UTC+2',
      old_behavior: 'shown as 21:30Z',
      new_behavior: 'shown as 23:30Z',
      quoted_diff: '+const t = localNow()',
      impacted_symbols: ['src/pages/campaigns.tsx:CampaignsPage'],
    };
    const workspace: WorkspacePort = {
      readFile: async () => ({ exists: true, text: 'export function CampaignsPage() {}' }),
    };
    const { model } = makeModel([
      toolTurn('report_finding', regression),
      toolTurn('read_file_context', { path: 'src/pages/campaigns.tsx' }),
      toolTurn('report_finding', regression),
      textTurn('done'),
    ]);

    const { findings, loop } = await new AgenticReviewer({
      model,
      store: new FakeStore(),
      workspace,
    }).review(DIFF);

    expect(loop.toolCallsByName.report_finding).toBe(2);
    expect(findings).toHaveLength(1);
    expect(findings[0].impactedSymbols).toEqual(['src/pages/campaigns.tsx:CampaignsPage']);
  });

  it('posts a low-confidence REGRESSION as possible; DRIFT keeps the floor', async () => {
    const store = new FakeStore();
    const { model } = makeModel([
      toolTurn('report_finding', {
        category: 'REGRESSION',
        confidence: 0.4,
        explanation: 'Local time is stored where UTC was.',
        input: 'a save at 23:30 in UTC+2',
        old_behavior: 'stored the UTC instant',
        new_behavior: 'stores the local wall-clock time',
        quoted_diff: '+const t = localNow()',
        impacted_symbols: ['localNow'],
      }),
      toolTurn('report_finding', findingArgs(0.4)),
      textTurn('done'),
    ]);

    const { findings } = await new AgenticReviewer({ model, store }).review(DIFF);

    expect(findings.map((f) => [f.category, f.possible])).toEqual([['REGRESSION', true]]);
  });

  it('keeps confirmed regressions first, one possible one, and drops the very unsure', async () => {
    // Distinct findings (dedup keys on the symbols and the quote), each naming code in the diff.
    const symbols = [['localNow'], ['utcNow'], ['localNow', 'utcNow']];
    const regression = (confidence: number, i: number) =>
      toolTurn('report_finding', {
        category: 'REGRESSION',
        confidence,
        explanation: `break ${i}`,
        input: `input ${i}`,
        old_behavior: 'old',
        new_behavior: 'new',
        quoted_diff: '+const t = localNow()',
        impacted_symbols: symbols[i],
      });
    const { model } = makeModel([
      toolTurn('report_finding', {
        category: 'REGRESSION',
        confidence: 0.1,
        explanation: 'unsure',
        input: 'x',
        old_behavior: 'a',
        new_behavior: 'b',
        quoted_diff: '+const t = localNow()',
        impacted_symbols: [],
      }),
      regression(0.3, 0),
      regression(0.45, 1),
      regression(0.8, 2),
      textTurn('done'),
    ]);

    const { findings } = await new AgenticReviewer({ model, store: new FakeStore() }).review(DIFF);

    expect(findings.map((f) => [f.confidence, f.possible ?? false])).toEqual([
      [0.8, false],
      [0.45, true],
    ]);
  });

  it('offers query_impact_zone only when a code graph is provided', async () => {
    // Without a graph: query_impact_zone is not in the offered tool set, and a
    // scripted call to it resolves to a self-correcting error (no such tool),
    // so the loop still completes with no finding.
    const withoutGraph = makeModel([
      toolTurn('query_impact_zone', { paths: ['a.ts'] }),
      textTurn('done'),
    ]);
    const r1 = await new AgenticReviewer({
      model: withoutGraph.model,
      store: new FakeStore(),
    }).review(DIFF);
    expect(offeredToolNames(withoutGraph.calls[0])).not.toContain('query_impact_zone');
    expect(offeredToolNames(withoutGraph.calls[0]).sort()).toEqual([
      'report_finding',
      'search_decisions',
    ]);
    expect(r1.findings).toHaveLength(0);

    // With a graph (and workspace): both conditional tools are offered and the
    // impact-zone call actually reaches the port.
    const graph = new FakeGraph();
    const workspace = new FakeWorkspace();
    const withGraph = makeModel([
      toolTurn('query_impact_zone', { paths: ['a.ts'], hops: 1 }),
      textTurn('done'),
    ]);
    await new AgenticReviewer({
      model: withGraph.model,
      store: new FakeStore(),
      graph,
      workspace,
    }).review(DIFF);
    // The workspace adds the readers (find_usages needs a workspace that can search).
    expect(offeredToolNames(withGraph.calls[0]).sort()).toEqual([
      'query_impact_zone',
      'read_file_context',
      'read_symbol',
      'report_finding',
      'search_decisions',
    ]);
    expect(graph.calls).toEqual([{ paths: ['a.ts'], hops: 1 }]);
  });
});

describe('repo facts in the first message', () => {
  it('marks public symbols, lists removed names still used, and states what the repo supports', async () => {
    const files: Record<string, string> = {
      'package.json': '{"engines":{"node":">=20"}}',
      'packages/lib/package.json': '{"name":"lib"}',
      'packages/lib/a.ts': 'export function save() {}',
      'packages/lib/b.ts': 'legacySaveAll(rows);',
    };
    const ws: WorkspacePort = {
      async readFile(path) {
        const text = files[path];
        return text === undefined ? { exists: false } : { exists: true, text };
      },
      async grep({ pattern }) {
        const re = new RegExp(pattern);
        return Object.entries(files).flatMap(([path, text]) =>
          text
            .split('\n')
            .map((line, i) => ({ path, line: i + 1, text: line }))
            .filter((h) => re.test(h.text)),
        );
      },
    };
    const graph = new FakeGraph();
    graph.zone = {
      changed: [{ name: 'save', filePath: 'packages/lib/a.ts' }],
      neighbors: [],
      fileCount: 1,
    };
    const diff = [
      'diff --git a/packages/lib/a.ts b/packages/lib/a.ts',
      '--- a/packages/lib/a.ts',
      '+++ b/packages/lib/a.ts',
      '-export function legacySaveAll() {}',
      '+export function save() {}',
    ].join('\n');
    const { model, calls } = makeModel([textTurn('done')]);
    await new AgenticReviewer({ model, store: new FakeStore(), graph, workspace: ws }).review(diff);

    const prompt = JSON.stringify(calls[0].prompt);
    expect(prompt).toContain('`save` (packages/lib/a.ts) [public]');
    expect(prompt).toContain('NAMES THIS PR REMOVED THAT THE CODE STILL USES');
    expect(prompt).toContain('`legacySaveAll`: packages/lib/b.ts:1');
    expect(prompt).toContain('WHAT THIS REPO SUPPORTS');
    expect(prompt).toContain('engines node >=20');
  });
});

describe('the changed-code worklist', () => {
  const GIT_DIFF = [
    'diff --git a/src/env.ts b/src/env.ts',
    '--- a/src/env.ts',
    '+++ b/src/env.ts',
    '@@ -1 +1 @@',
    '-return files',
    '+return files.map((f) => join(dir, f))',
  ].join('\n');

  it('puts the changed symbols and their callers in the first message', async () => {
    const graph = new FakeGraph();
    graph.zone = {
      changed: [{ name: 'getEnvFiles', filePath: 'src/env.ts' }],
      neighbors: [{ name: 'handleHMRUpdate', filePath: 'src/hmr.ts', depth: 1 }],
      fileCount: 2,
    };
    const { model, calls } = makeModel([textTurn('done')]);
    await new AgenticReviewer({ model, store: new FakeStore(), graph }).review(GIT_DIFF);

    expect(graph.calls).toEqual([{ paths: ['src/env.ts'], hops: 1 }]);
    const prompt = JSON.stringify(calls[0].prompt);
    expect(prompt).toContain('CHANGED CODE (from the code graph)');
    expect(prompt).toContain('getEnvFiles');
    expect(prompt).toContain('handleHMRUpdate');
  });

  it('leaves the section out when the graph finds no changed symbol or fails', async () => {
    const empty = new FakeGraph();
    empty.zone = { changed: [], neighbors: [], fileCount: 0 };
    const a = makeModel([textTurn('done')]);
    await new AgenticReviewer({ model: a.model, store: new FakeStore(), graph: empty }).review(
      GIT_DIFF,
    );
    expect(JSON.stringify(a.calls[0].prompt)).not.toContain('CHANGED CODE');

    const failing: CodeGraphPort = {
      impactZone: async () => {
        throw new Error('graph down');
      },
    };
    const b = makeModel([textTurn('done')]);
    await new AgenticReviewer({ model: b.model, store: new FakeStore(), graph: failing }).review(
      GIT_DIFF,
    );
    expect(JSON.stringify(b.calls[0].prompt)).not.toContain('CHANGED CODE');
  });

  it('lists at most MAX_LISTED_CALLERS callers and counts the rest', () => {
    const neighbors = Array.from({ length: MAX_LISTED_CALLERS + 3 }, (_, i) => ({
      name: `caller${i}`,
    }));
    const text = renderChangedCode({ changed: [{ name: 'f' }], neighbors, fileCount: 1 });
    expect(text).toContain(`caller${MAX_LISTED_CALLERS - 1}`);
    expect(text).not.toContain(`caller${MAX_LISTED_CALLERS}\``);
    expect(text).toContain('and 3 more');
  });

  it('reads post-image paths from diff headers', () => {
    expect(diffPaths(GIT_DIFF)).toEqual(['src/env.ts']);
    expect(diffPaths(DIFF)).toEqual([]);
  });
});

describe('the decisions section', () => {
  const decision = (i: number): DecisionSearchResult => ({
    id: `dec-${i}`,
    title: `Decision ${i}`,
    source: '',
    tier: 'explicit',
    body: `Rule number ${i}.`,
    distance: 0.5,
  });
  const ALL = Array.from({ length: 8 }, (_, i) => decision(i));

  class ListingStore implements DecisionStorePort {
    constructor(private readonly rows: DecisionSearchResult[]) {}
    async searchSimilar(): Promise<DecisionSearchResult[]> {
      return this.rows.slice(0, 2);
    }
    async listAll(): Promise<DecisionSearchResult[]> {
      return this.rows;
    }
  }
  class Ranker implements DecisionRankerPort {
    seen = 0;
    constructor(private readonly scores: Record<string, DecisionScore>) {}
    async score(input: { decisions: DecisionSearchResult[] }) {
      this.seen = input.decisions.length;
      return new Map(Object.entries(this.scores));
    }
  }
  const promptOf = async (deps: Partial<ConstructorParameters<typeof AgenticReviewer>[0]>) => {
    const { model, calls } = makeModel([textTurn('done')]);
    await new AgenticReviewer({ model, store: new FakeStore(), ...deps }).review(DIFF, {
      prTitle: 'Switch to local time',
    });
    return JSON.stringify(calls[0].prompt);
  };

  it('offers no decision search, and says so, when the store holds no decisions', async () => {
    const { model, calls } = makeModel([textTurn('done')]);
    await new AgenticReviewer({ model, store: new ListingStore([]) }).review(DIFF);

    expect(offeredToolNames(calls[0])).not.toContain('search_decisions');
    expect(JSON.stringify(calls[0].prompt)).toContain('no recorded decisions yet');
  });

  it('offers the decision search when the store holds decisions', async () => {
    const { model, calls } = makeModel([textTurn('done')]);
    await new AgenticReviewer({ model, store: new ListingStore(ALL) }).review(DIFF);

    expect(offeredToolNames(calls[0])).toContain('search_decisions');
    expect(JSON.stringify(calls[0].prompt)).not.toContain('no recorded decisions yet');
  });

  it('shows the nearest decisions when there is no ranker', async () => {
    const prompt = await promptOf({});
    expect(prompt).toContain('DECISIONS THAT MAY GOVERN THIS CHANGE');
    expect(prompt).toContain('dec-1');
  });

  it("shows the ranker's most relevant decisions from the whole store, plus flagged ones", async () => {
    const scores: Record<string, DecisionScore> = {};
    ALL.forEach((d, i) => {
      scores[d.id] = { relevance: i / 10, contradicts: 0 };
    });
    scores['dec-0'] = { relevance: 0, contradicts: 0.9 }; // least relevant, but flagged
    const ranker = new Ranker(scores);
    const prompt = await promptOf({ store: new ListingStore(ALL), decisionRanker: ranker });

    expect(ranker.seen).toBe(ALL.length);
    const shown = ALL.filter((d) => prompt.includes(`\`${d.id}\``)).map((d) => d.id);
    expect(shown).toHaveLength(MAX_SHOWN_DECISIONS + 1);
    expect(shown).toContain('dec-0');
    expect(shown).not.toContain('dec-1');
    expect(prompt.indexOf('dec-7')).toBeLessThan(prompt.indexOf('dec-3'));
  });

  it('keeps a low-confidence DRIFT when the ranker rated that decision contradicted', async () => {
    const scores: Record<string, DecisionScore> = {
      'dec-0': { relevance: 0.9, contradicts: 0.9 },
      'dec-1': { relevance: 0.8, contradicts: 0.1 },
    };
    const drift = (id: string) =>
      toolTurn('report_finding', {
        category: 'DRIFT',
        decision_id: id,
        decision_title: id,
        confidence: 0.4,
        explanation: 'The diff contradicts it.',
        quoted_diff: '+const t = localNow()',
      });
    const { model } = makeModel([drift('dec-0'), drift('dec-1'), textTurn('done')]);
    const { findings } = await new AgenticReviewer({
      model,
      store: new ListingStore(ALL.slice(0, 2)),
      decisionRanker: new Ranker(scores),
    }).review(DIFF);

    expect(findings.map((f) => f.decisionId)).toEqual(['dec-0']);
  });

  it('asks for a verdict on every shown decision before finishing, and keeps drift reported then', async () => {
    const { model, calls } = makeModel([
      textTurn('No problems found.'),
      toolTurn('report_finding', {
        category: 'DRIFT',
        decision_id: 'dec-1',
        decision_title: 'dec-1',
        confidence: 0.7,
        explanation: 'The diff contradicts it.',
        quoted_diff: '+const t = localNow()',
      }),
      textTurn('One drift: dec-1 contradicted.'),
    ]);
    const { findings, loop } = await new AgenticReviewer({
      model,
      store: new FakeStore([DECISION]),
    }).review(DIFF);

    // The finishing check is appended once the model first concludes, never sent up
    // front, and lists every shown decision by id.
    const checkMessage = JSON.stringify(decisionCheck([DECISION])).slice(1, -1);
    const check = JSON.stringify(calls[1].prompt);
    expect(check).toContain(checkMessage);
    expect(check).toContain('`dec-1`');
    expect(JSON.stringify(calls[0].prompt)).not.toContain(checkMessage);
    expect(findings.map((f) => [f.category, f.decisionId])).toEqual([['DRIFT', 'dec-1']]);
    expect(loop.finalText).toBe('One drift: dec-1 contradicted.');
  });

  it('sends no finishing check when no decisions are shown', async () => {
    const { model, calls } = makeModel([textTurn('done')]);
    await new AgenticReviewer({ model, store: new FakeStore([]) }).review(DIFF);
    expect(calls).toHaveLength(1);
  });

  it('falls back to the nearest decisions when the ranker fails', async () => {
    const failing: DecisionRankerPort = {
      score: async () => {
        throw new Error('ranker down');
      },
    };
    const prompt = await promptOf({ store: new ListingStore(ALL), decisionRanker: failing });
    expect(prompt).toContain('`dec-0`');
    expect(prompt).toContain('`dec-1`');
    expect(prompt).not.toContain('`dec-2`');
  });

  it('leaves the section out when the store has no decisions', async () => {
    const prompt = await promptOf({ store: new FakeStore([]) });
    expect(prompt).not.toContain('DECISIONS THAT MAY GOVERN');
  });
});

describe('buildUserMessage', () => {
  it('includes the intent section with title and description, plus the diff', () => {
    const msg = buildUserMessage(DIFF, {
      prTitle: 'Switch to local time',
      prDescription: 'Intentionally moving off UTC.',
    });
    expect(msg).toContain("AUTHOR'S STATED INTENT");
    expect(msg).toContain('Switch to local time');
    expect(msg).toContain('Intentionally moving off UTC.');
    expect(msg).toContain('## DIFF');
    expect(msg).toContain('localNow()');
  });

  it('limits the stated intent to the change it describes', () => {
    const msg = buildUserMessage(DIFF, { prTitle: 'Switch to local time' });
    expect(msg).toContain('still yours to check');
    expect(msg).not.toContain('not a regression. Only flag');
  });

  it('asks for the changed code itself to be checked, not only its callers', () => {
    const msg = buildUserMessage(DIFF);
    expect(msg).toContain('Check the changed code itself');
    expect(msg).toContain('name the input, the old outcome and the new outcome');
  });

  it('omits the intent section when neither title nor description is given', () => {
    const msg = buildUserMessage(DIFF);
    expect(msg).not.toContain("AUTHOR'S STATED INTENT");
    expect(msg).toContain('## DIFF');
  });

  it('truncates a diff longer than MAX_DIFF_CHARS with a marker', () => {
    const bigDiff = `+${'x'.repeat(MAX_DIFF_CHARS + 100)}`;
    const msg = buildUserMessage(bigDiff);
    expect(msg).toContain('... [truncated]');
  });

  it('shows the diff packed: lockfiles out and named, changed source first', () => {
    const diff = [
      'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml',
      '--- a/pnpm-lock.yaml',
      '+++ b/pnpm-lock.yaml',
      '@@ -1 +1 @@',
      '-lodash: 4.17.20',
      '+lodash: 4.17.21',
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-const t = utcNow()',
      '+const t = localNow()',
    ].join('\n');
    const section = buildUserMessage(diff).split('## DIFF')[1] ?? '';
    expect(section.trim().startsWith('diff --git a/src/a.ts')).toBe(true);
    expect(section).not.toContain('+lodash: 4.17.21');
    expect(section).toContain('not shown: `pnpm-lock.yaml` (+1 −1)');
  });

  it('includes a manual reviewer instruction as a prioritized request', () => {
    const msg = buildUserMessage(DIFF, { instruction: 'focus on the migration files' });
    expect(msg).toContain('REVIEWER REQUEST (manual trigger)');
    expect(msg).toContain('focus on the migration files');
    // Still framed as a scope, not a lowered bar.
    expect(msg).toContain('does not lower the bar');
  });

  it('omits the reviewer-request section when the instruction is blank', () => {
    expect(buildUserMessage(DIFF, { instruction: '   ' })).not.toContain('REVIEWER REQUEST');
    expect(buildUserMessage(DIFF)).not.toContain('REVIEWER REQUEST');
  });

  // Measured against a replay of vitejs/vite#15365
  // (where `getEnvFilesForMode` changed its return shape from bare filenames to
  // absolute paths and the one caller kept comparing against `path.basename`).
  // The agent had the broken caller in its impact zone on every run and still
  // reported nothing, because the call site appeared in the diff — it read "the
  // author passed the new argument" as proof the caller was fine and never opened
  // the file. The same words placed in AGENTIC_SYSTEM changed nothing (0/2 runs);
  // in this user-turn prefix they produced the finding at 0.92 (2/2), so the
  // placement is load-bearing, not incidental.
  it('directs the agent to verify callers, including ones the diff already touched', () => {
    const msg = buildUserMessage(DIFF);
    expect(msg).toContain('read_file_context');
    // Callers the diff itself edited are named as needing verification too.
    expect(msg).toMatch(
      /callers (that )?this diff (has )?already (modified|changed|edited|touched)/i,
    );
    expect(msg).toContain('not evidence it is correct');
  });

  // The caller guidance above was added to a prefix that had, until then, been
  // entirely about decisions. That demoted drift to the first half of the turn
  // and left the last instruction before the diff pointing at callers, after
  // which mention-triggered reviews stopped filing DRIFT at all
  // retrieved the contradicting decision at rank 1 (distance 0.235) and still
  // reported nothing. The prefix must close on the drift duty, not the caller one.
  it('closes the prefix on the drift duty, after the caller instructions', () => {
    const msg = buildUserMessage(DIFF);
    expect(msg).toContain('Report both kinds');
    // The drift duty is an instruction to report, not only a bar to clear.
    expect(msg.toLowerCase()).toContain('report every contradiction');
    const lastCallerCue = msg.lastIndexOf('no broken callers');
    const lastDriftCue = msg.toLowerCase().lastIndexOf('report every contradiction');
    expect(lastCallerCue).toBeGreaterThan(-1);
    expect(lastDriftCue).toBeGreaterThan(lastCallerCue);
  });

  it('states both finding duties affirmatively on a manual-trigger review', () => {
    const msg = buildUserMessage(DIFF, { instruction: 'check the env handling' });
    // Two failure modes bracket this wording, and it has to avoid both.
    // Demanding "a contradiction backed by a decision" for *every* finding
    // suppressed regressions on mention-triggered reviews; replacing it with a
    // purely passive evidence bar ("report only what you have verified") then
    // suppressed DRIFT on the same reviews. Both duties
    // must read as instructions to report, not merely as bars to clear.
    expect(msg).not.toContain('only report a contradiction backed by a decision');
    expect(msg).not.toContain('report only what you have verified');
    expect(msg).toContain('report every contradiction you can back with a decision');
    expect(msg).toContain('every caller you confirmed the change breaks');
  });
});
