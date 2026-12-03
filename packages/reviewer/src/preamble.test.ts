import type {
  ChangedSymbolsResult,
  CodeGraph,
  Decision,
  DecisionSearchHit,
  DecisionSearchQuery,
  EmbedRequest,
  EmbedResult,
  Embedder,
  GrepHit,
  GrepQuery,
  ImpactQuery,
  ImpactResult,
  ReadRange,
  SymbolContextResult,
  SymbolSearchResult,
  TraceResult,
  WorkspaceReader,
} from '@repo/core';
import { describe, expect, it } from 'vitest';
import {
  type BuildReviewPreambleDeps,
  STRIPPED_PATH_PATTERNS,
  buildReviewPreamble,
  detectRemovedExportedSymbolNames,
  isStrippedPath,
} from './preamble.js';
import type { DecisionSearchDeps } from './reviewer.js';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeCodeGraph implements CodeGraph {
  readonly baseRefs: string[] = [];
  constructor(private readonly result: ChangedSymbolsResult) {}
  async detectChanges(baseRef: string): Promise<ChangedSymbolsResult> {
    this.baseRefs.push(baseRef);
    return this.result;
  }
  async impact(): Promise<ImpactResult> {
    throw new Error('not used by buildReviewPreamble');
  }
  async symbolContext(query: ImpactQuery): Promise<SymbolContextResult> {
    return {
      target: {
        uid: query.uid ?? '',
        name: query.name ?? '',
        kind: query.kind ?? 'Unknown',
        filePath: query.filePath ?? '',
      },
      callers: [],
      callees: [],
      processes: [],
      truncated: false,
    };
  }
  async trace(): Promise<TraceResult> {
    return { found: false, hops: [], truncated: false };
  }
  async search(): Promise<SymbolSearchResult> {
    return { results: [], truncated: false };
  }
}

class FakeWorkspace implements WorkspaceReader {
  readonly greps: GrepQuery[] = [];
  constructor(private readonly hits: GrepHit[] = []) {}
  async readFile(_path: string, _range?: ReadRange): Promise<string> {
    return '';
  }
  async grep(query: GrepQuery): Promise<GrepHit[]> {
    this.greps.push(query);
    return this.hits;
  }
}

const DECISION: Decision = {
  id: '11111111-1111-1111-1111-111111111111',
  title: 'billing math must round half-up',
  rationale: 'Avoids penny drift across invoices.',
} as unknown as Decision;

class FakeDecisionRepo {
  readonly queries: DecisionSearchQuery[] = [];
  async search(query: DecisionSearchQuery): Promise<DecisionSearchHit[]> {
    this.queries.push(query);
    return [{ decision: DECISION, similarity: 0.77 }];
  }
}

class FakeEmbedder implements Embedder {
  readonly dimension = 3;
  readonly requests: EmbedRequest[] = [];
  async embed(request: EmbedRequest): Promise<EmbedResult> {
    this.requests.push(request);
    return {
      embeddings: request.texts.map(() => [0.1, 0.2, 0.3]),
      model: 'fake',
      inputTokens: 0,
      costUsd: 0,
    };
  }
}

// ---------------------------------------------------------------------------
// Fixture diff: a deleted-exported-symbol case + a stripped lockfile.
// ---------------------------------------------------------------------------

const FIXTURE_DIFF = `diff --git a/src/billing.ts b/src/billing.ts
index 1111111..2222222 100644
--- a/src/billing.ts
+++ b/src/billing.ts
@@ -1,7 +1,6 @@
 export function otherHelper() {
   return 1;
 }
-export function computeCost(a, b) {
-  return a + b;
-}
+export function computeCost(a, b, c) {
+  return a + b + c;
+}
diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml
index 3333333..4444444 100644
--- a/pnpm-lock.yaml
+++ b/pnpm-lock.yaml
@@ -10,3 +10,4 @@
 lockfileVersion: '6.0'
+  some-dep: 1.2.3
`;

const CHANGED_SYMBOLS_RESULT: ChangedSymbolsResult = {
  changedSymbols: [
    {
      symbol: {
        uid: 'Function:src/billing.ts:computeCost',
        name: 'computeCost',
        kind: 'Function',
        filePath: 'src/billing.ts',
        startLine: 4,
        endLine: 6,
      },
      changeKind: 'MODIFIED',
      exported: true,
    },
  ],
  affectedProcesses: [{ name: 'billing-flow', risk: 'MEDIUM' }],
  risk: 'MEDIUM',
  truncated: false,
};

const SURVIVING_REFERENCE: GrepHit = {
  path: 'src/invoice.ts',
  line: 12,
  text: 'const total = computeCost(price, tax);',
};

function baseDeps(): BuildReviewPreambleDeps & {
  workspace: FakeWorkspace;
  codeGraph: FakeCodeGraph;
} {
  return {
    codeGraph: new FakeCodeGraph(CHANGED_SYMBOLS_RESULT),
    workspace: new FakeWorkspace([SURVIVING_REFERENCE]),
  };
}

describe('buildReviewPreamble', () => {
  it('assembles the deterministic preamble: guard, stripping, gists, decisions', async () => {
    const decisionRepo = new FakeDecisionRepo();
    const embedder = new FakeEmbedder();
    const decisions: DecisionSearchDeps = {
      repo: decisionRepo as unknown as DecisionSearchDeps['repo'],
      embedder,
      orgId: 'org-1',
      repoId: 'repo-1',
    };
    const deps: BuildReviewPreambleDeps = { ...baseDeps(), decisions };

    const preamble = await buildReviewPreamble(
      { rawDiff: FIXTURE_DIFF, mergeBase: 'basebeefbaseebeefbaseebeefbaseebeefbasee' },
      deps,
    );

    // changedExportedSymbols / risk / affectedProcesses straight from detectChanges.
    expect(preamble.changedExportedSymbols).toHaveLength(1);
    expect(preamble.changedExportedSymbols[0]?.name).toBe('computeCost');
    expect(preamble.risk).toBe('MEDIUM');
    expect(preamble.affectedProcesses).toEqual([{ name: 'billing-flow', risk: 'MEDIUM' }]);

    // Stripping: the lockfile is named, excluded from strippedDiff and fileChanges.
    expect(preamble.strippedPaths).toEqual(['pnpm-lock.yaml']);
    expect(preamble.strippedDiff).not.toContain('pnpm-lock.yaml');
    expect(preamble.strippedDiff).toContain('src/billing.ts');
    expect(preamble.fileChanges.map((f) => f.path)).toEqual(['src/billing.ts']);
    expect(preamble.fileChanges[0]?.gist).toContain('computeCost');

    // Deleted-symbol guard: computeCost was removed (as exported) and has a
    // surviving reference outside the diff.
    expect(preamble.preSeededCandidates).toHaveLength(1);
    expect(preamble.preSeededCandidates[0]).toEqual({
      symbol: 'computeCost',
      filePath: 'src/billing.ts',
      survivingReferences: [SURVIVING_REFERENCE],
    });

    // Candidate decisions, capped at 5.
    expect(preamble.candidateDecisions).toHaveLength(1);
    expect(preamble.candidateDecisions[0]?.id).toBe(DECISION.id);
    expect(preamble.candidateDecisions[0]?.similarity).toBe(0.77);
    expect(decisionRepo.queries[0]?.orgId).toBe('org-1');
    expect(decisionRepo.queries[0]?.repoId).toBe('repo-1');
    expect(decisionRepo.queries[0]?.paths).toEqual(['src/billing.ts']);
  });

  it('surfaces a decision matching only ONE file even when a whole-diff query would dilute it', async () => {
    // Regression test: a multi-file diff where one file (an ADR rewrite) is a
    // strong match for a decision, but the other files' unrelated symbols
    // would swamp a single whole-diff query embedding. `FakeDecisionRepo`
    // simulates the dilution directly — it only returns the ADR decision for
    // a query scoped to the ADR path; every other query (including the
    // whole-diff one, scoped to every path) returns nothing for it.
    const adrDecision: Decision = {
      id: '22222222-2222-2222-2222-222222222222',
      title: 'Do not depend on external database services',
      rationale: 'Use SQLite with sqlite-vec for the local decision store.',
    } as unknown as Decision;

    class DilutingDecisionRepo {
      readonly queries: DecisionSearchQuery[] = [];
      async search(query: DecisionSearchQuery): Promise<DecisionSearchHit[]> {
        this.queries.push(query);
        const isAdrOnlyQuery = query.paths?.length === 1 && query.paths[0] === 'docs/adr.md';
        return isAdrOnlyQuery ? [{ decision: adrDecision, similarity: 0.9 }] : [];
      }
    }

    const multiFileDiff = `diff --git a/src/cli.ts b/src/cli.ts
index 1111111..2222222 100644
--- a/src/cli.ts
+++ b/src/cli.ts
@@ -1,2 +1,2 @@
-export function run() {}
+export function run(opts) {}
diff --git a/docs/adr.md b/docs/adr.md
index 3333333..4444444 100644
--- a/docs/adr.md
+++ b/docs/adr.md
@@ -1,2 +1,2 @@
-We use SQLite; we do not depend on Postgres.
+We use PostgreSQL as the required backing store.
`;
    const changedSymbols: ChangedSymbolsResult = {
      changedSymbols: [
        {
          symbol: {
            uid: 'Function:src/cli.ts:run',
            name: 'run',
            kind: 'Function',
            filePath: 'src/cli.ts',
            startLine: 1,
            endLine: 1,
          },
          changeKind: 'MODIFIED',
          exported: true,
        },
      ],
      affectedProcesses: [],
      risk: 'HIGH',
      truncated: false,
    };

    const decisionRepo = new DilutingDecisionRepo();
    const embedder = new FakeEmbedder();
    const decisions: DecisionSearchDeps = {
      repo: decisionRepo as unknown as DecisionSearchDeps['repo'],
      embedder,
      orgId: 'org-1',
      repoId: 'repo-1',
    };
    const deps: BuildReviewPreambleDeps = {
      codeGraph: new FakeCodeGraph(changedSymbols),
      workspace: new FakeWorkspace([]),
      decisions,
    };

    const preamble = await buildReviewPreamble({ rawDiff: multiFileDiff, mergeBase: 'base' }, deps);

    // One query per kept file, plus one whole-diff query.
    expect(decisionRepo.queries).toHaveLength(3);
    expect(
      decisionRepo.queries.some((q) => q.paths?.length === 1 && q.paths[0] === 'docs/adr.md'),
    ).toBe(true);

    // The ADR-scoped query found it even though the whole-diff query didn't.
    expect(preamble.candidateDecisions).toHaveLength(1);
    expect(preamble.candidateDecisions[0]?.id).toBe(adrDecision.id);
    expect(preamble.candidateDecisions[0]?.similarity).toBe(0.9);
  });

  it('embeds actual added/removed diff content per file, not just the mechanical gist', async () => {
    // Regression test: the per-file query text used to be built only from the
    // path/gist/symbol names, which for a prose file (an ADR) carries none of
    // the actual reworded content — a live run showed this ranks the real
    // decision far below unrelated ones, because the gist ("touches Use
    // PostgreSQL + pgvector for the decision store, Decision, Consequences")
    // reads as lexically close to decisions ABOUT documentation, not to the
    // decision the ADR itself replaces. Verify the embedder is actually asked
    // to embed the changed prose ("do not depend on Postgres"), not just the
    // gist.
    const adrDiff = `diff --git a/docs/adr.md b/docs/adr.md
index 3333333..4444444 100644
--- a/docs/adr.md
+++ b/docs/adr.md
@@ -1,2 +1,2 @@
-We use SQLite; we do not depend on Postgres or any external service.
+We use PostgreSQL as the required backing store.
`;
    const decisionRepo = new FakeDecisionRepo();
    const embedder = new FakeEmbedder();
    const decisions: DecisionSearchDeps = {
      repo: decisionRepo as unknown as DecisionSearchDeps['repo'],
      embedder,
      orgId: 'org-1',
      repoId: 'repo-1',
    };
    const deps: BuildReviewPreambleDeps = {
      codeGraph: new FakeCodeGraph({
        changedSymbols: [],
        affectedProcesses: [],
        risk: 'HIGH',
        truncated: false,
      }),
      workspace: new FakeWorkspace([]),
      decisions,
    };

    await buildReviewPreamble({ rawDiff: adrDiff, mergeBase: 'base' }, deps);

    const perFileQueryText = embedder.requests[0]?.texts[0] ?? '';
    expect(perFileQueryText).toContain('do not depend on Postgres');
    expect(perFileQueryText).toContain('PostgreSQL as the required backing store');
  });

  it('returns no candidate decisions when no decision store is supplied', async () => {
    const preamble = await buildReviewPreamble(
      { rawDiff: FIXTURE_DIFF, mergeBase: 'base' },
      baseDeps(),
    );
    expect(preamble.candidateDecisions).toEqual([]);
  });

  it('keeps a removed exported symbol as a candidate even with zero surviving references', async () => {
    const deps = {
      codeGraph: new FakeCodeGraph(CHANGED_SYMBOLS_RESULT),
      workspace: new FakeWorkspace([]),
    };
    const preamble = await buildReviewPreamble({ rawDiff: FIXTURE_DIFF, mergeBase: 'base' }, deps);
    expect(preamble.preSeededCandidates).toHaveLength(1);
    expect(preamble.preSeededCandidates[0]?.survivingReferences).toEqual([]);
  });
});

describe('isStrippedPath', () => {
  it.each([
    'pnpm-lock.yaml',
    'package-lock.json',
    'yarn.lock',
    'bun.lockb',
    'Cargo.lock',
    'poetry.lock',
    'composer.lock',
    'go.sum',
    'src/__snapshots__/foo.test.ts.snap',
    'foo.snap',
    'vendor/thing.go',
    'node_modules/x/index.js',
    'packages/reviewer/dist/index.js',
    'apps/web/build/main.js',
    'public/app.min.js',
    'public/app.min.css',
    'packages/core/dist/index.js.map',
    'src/generated/client.ts',
    'src/schema.generated.ts',
  ])('strips %s', (path) => {
    expect(isStrippedPath(path)).toBe(true);
  });

  it.each(['src/billing.ts', 'packages/reviewer/src/preamble.ts', 'README.md'])(
    'does not strip %s',
    (path) => {
      expect(isStrippedPath(path)).toBe(false);
    },
  );

  it('exposes the pattern list for callers who need it', () => {
    expect(STRIPPED_PATH_PATTERNS.length).toBeGreaterThan(0);
  });
});

describe('detectRemovedExportedSymbolNames', () => {
  it.each([
    ['export function computeCost(a, b) {', ['computeCost']],
    ['export async function computeCost(a, b) {', ['computeCost']],
    ['export default function computeCost(a, b) {', ['computeCost']],
    ['export const computeCost = (a, b) => a + b;', ['computeCost']],
    ['export let computeCost = 1;', ['computeCost']],
    ['export class CostCalculator {', ['CostCalculator']],
    ['export interface CostInput {', ['CostInput']],
    ['export type CostInput = { a: number };', ['CostInput']],
    ['export enum CostKind {', ['CostKind']],
    ['export { computeCost };', ['computeCost']],
    ['export { computeCost, otherHelper };', ['computeCost', 'otherHelper']],
    ['export { internalName as computeCost };', ['computeCost']],
    ['  export function indented(a) {', ['indented']],
  ] as const)('detects %s -> %j', (line, expected) => {
    expect(detectRemovedExportedSymbolNames(line)).toEqual(expected);
  });

  it.each([
    'return computeCost(a, b);',
    'const computeCost = 1;',
    '// export function computeCost() {}',
    'function computeCost(a, b) {',
  ])('finds nothing in a non-export line: %s', (line) => {
    expect(detectRemovedExportedSymbolNames(line)).toEqual([]);
  });
});
