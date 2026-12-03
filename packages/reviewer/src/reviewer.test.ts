import type {
  ChangedSymbolsResult,
  CodeGraph,
  Decision,
  DecisionRepository,
  DecisionSearchHit,
  DecisionSearchQuery,
  EmbedRequest,
  EmbedResult,
  Embedder,
  GrepHit,
  GrepQuery,
  ImpactQuery,
  ImpactResult,
  ModelTier,
  ReadRange,
  SymbolContextResult,
  SymbolSearchResult,
  TraceResult,
  WorkspaceReader,
} from '@repo/core';
import type { LanguageModel } from 'ai';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_STEPS,
  type GetModel,
  type ReviewInput,
  TOOL_NAMES,
  UNTRUSTED_OPEN,
  runReview,
} from './reviewer.js';

const ZERO_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, reasoning: 0 },
  totalTokens: 0,
};

/** One scripted model turn: emit text and/or tool calls, with a finish reason. */
interface Turn {
  text?: string;
  toolCalls?: { toolCallId: string; toolName: string; input: unknown }[];
  finish?: 'stop' | 'tool-calls';
}

function tool(id: string, name: string, args: unknown): Turn {
  return { finish: 'tool-calls', toolCalls: [{ toolCallId: id, toolName: name, input: args }] };
}

/**
 * A `getModel` factory backed by a scripted, provider-free AI SDK model — the
 * exact seam `bench` uses to replay against a live model. Each `doGenerate`
 * returns the next scripted turn and records the call so tests can assert the
 * loop fed tool results back.
 */
function makeGetModel(script: Turn[]): {
  getModel: GetModel;
  // biome-ignore lint/suspicious/noExplicitAny: recorded provider call options.
  calls: any[];
  tiers: ModelTier[];
} {
  // biome-ignore lint/suspicious/noExplicitAny: recorded provider call options.
  const calls: any[] = [];
  const tiers: ModelTier[] = [];
  let index = 0;
  const model = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    // biome-ignore lint/suspicious/noExplicitAny: minimal V4 generate stub.
    async doGenerate(options: any) {
      calls.push(options);
      const next = script[index] ?? { finish: 'stop' as const };
      index += 1;
      // biome-ignore lint/suspicious/noExplicitAny: V4 content parts.
      const content: any[] = [];
      if (next.text) content.push({ type: 'text', text: next.text });
      for (const tc of next.toolCalls ?? []) {
        content.push({
          type: 'tool-call',
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          input: JSON.stringify(tc.input),
        });
      }
      const unified = next.finish ?? (next.toolCalls?.length ? 'tool-calls' : 'stop');
      return {
        content,
        finishReason: { unified, raw: undefined },
        usage: ZERO_USAGE,
        warnings: [],
      };
    },
    async doStream() {
      throw new Error('not used');
    },
  };
  const getModel: GetModel = (tier) => {
    tiers.push(tier);
    return model as unknown as LanguageModel;
  };
  return { getModel, calls, tiers };
}

const IMPACT: ImpactResult = {
  target: {
    uid: 'Function:pkg/config.ts:loadConfig',
    name: 'loadConfig',
    kind: 'Function',
    filePath: 'pkg/config.ts',
  },
  direction: 'upstream',
  impacted: [
    {
      symbol: {
        uid: 'Function:pkg/router.ts:buildRouter',
        name: 'buildRouter',
        kind: 'Function',
        filePath: 'pkg/router.ts',
        startLine: 20,
      },
      depth: 1,
      confidence: 0.9,
      relationType: 'CALLS',
    },
  ],
  risk: 'HIGH',
  epistemic: 'APPROXIMATE',
  boundaries: ['dynamic dispatch not traced'],
};

class FakeCodeGraph implements CodeGraph {
  readonly queries: ImpactQuery[] = [];
  constructor(private readonly result: ImpactResult) {}
  async impact(query: ImpactQuery): Promise<ImpactResult> {
    this.queries.push(query);
    return this.result;
  }
  // Stubs for the CodeGraph methods the reviewer doesn't exercise yet —
  // degraded-but-schema-valid results, not used by any current test.
  async detectChanges(): Promise<ChangedSymbolsResult> {
    return { changedSymbols: [], affectedProcesses: [], risk: 'LOW', truncated: false };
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
  readonly reads: string[] = [];
  readonly greps: GrepQuery[] = [];
  constructor(
    private readonly files: Record<string, string> = {},
    private readonly hits: GrepHit[] = [],
  ) {}
  async readFile(path: string, _range?: ReadRange): Promise<string> {
    this.reads.push(path);
    return this.files[path] ?? '';
  }
  async grep(query: GrepQuery): Promise<GrepHit[]> {
    this.greps.push(query);
    return this.hits;
  }
}

const baseInput: ReviewInput = {
  diff: '-export function loadConfig(a) {}\n+export function loadConfig(a, b) {}',
  title: 'Add required arg to loadConfig',
  systemPrompt: 'You are the reviewer. Investigate and report regressions.',
};

const regressionArgs = {
  category: 'REGRESSION',
  severity: 'HIGH',
  confidence: 0.85,
  title: 'loadConfig signature change breaks buildRouter',
  body: 'buildRouter calls loadConfig(a) but the new signature requires (a, b).',
  location: { path: 'pkg/router.ts', line: 21 },
  impactedSymbolUids: ['Function:pkg/router.ts:buildRouter'],
  evidence: [{ path: 'pkg/router.ts', startLine: 21, quote: 'loadConfig(a)' }],
};

describe('runReview', () => {
  it('runs tools, feeds results back, and returns the reported finding on the judge tier', async () => {
    const { getModel, calls, tiers } = makeGetModel([
      tool('c1', TOOL_NAMES.findImpactZone, { name: 'loadConfig', direction: 'upstream' }),
      tool('c2', TOOL_NAMES.reportFinding, regressionArgs),
      { finish: 'stop', text: 'Reviewed.' },
    ]);
    const codeGraph = new FakeCodeGraph(IMPACT);

    const result = await runReview(baseInput, {
      getModel,
      codeGraph,
      workspace: new FakeWorkspace(),
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].category).toBe('REGRESSION');
    expect(result.findings[0].title).toBe(regressionArgs.title);
    expect(result.stopReason).toBe('completed');
    // Defaults to the judge tier; the impact tool actually ran.
    expect(tiers).toContain('judge');
    expect(codeGraph.queries).toHaveLength(1);
    // The diff reached the model, fenced as untrusted.
    const userText = JSON.stringify(calls[0].prompt);
    expect(userText).toContain(UNTRUSTED_OPEN);
  });

  it('fences a malformed finding as a self-correcting error instead of throwing', async () => {
    const { getModel } = makeGetModel([
      // Missing required fields → findingSchema rejects, tool returns { error }.
      tool('c1', TOOL_NAMES.reportFinding, { title: 'incomplete' }),
      { finish: 'stop', text: 'done' },
    ]);
    const result = await runReview(baseInput, {
      getModel,
      codeGraph: new FakeCodeGraph(IMPACT),
      workspace: new FakeWorkspace(),
    });
    expect(result.findings).toHaveLength(0);
    expect(result.stopReason).toBe('completed');
  });

  it('reports max_steps when the model keeps calling tools past the cap', async () => {
    // Script only tool-call turns so the loop always hits the cap.
    const script: Turn[] = Array.from({ length: DEFAULT_MAX_STEPS + 2 }, (_, i) =>
      tool(`c${i}`, TOOL_NAMES.grep, { pattern: 'loadConfig' }),
    );
    const { getModel } = makeGetModel(script);
    const result = await runReview(
      { ...baseInput },
      {
        getModel,
        codeGraph: new FakeCodeGraph(IMPACT),
        workspace: new FakeWorkspace(),
        maxSteps: 3,
      },
    );
    expect(result.steps).toBe(3);
    expect(result.stopReason).toBe('max_steps');
  });

  it('offers search_decisions only when a decision store is supplied', async () => {
    const decision: Decision = {
      id: '11111111-1111-1111-1111-111111111111',
      title: 'api must not import db directly',
      rationale: 'Data access goes through a repository interface.',
    } as unknown as Decision;

    class FakeDecisions implements Partial<DecisionRepository> {
      async search(_q: DecisionSearchQuery): Promise<DecisionSearchHit[]> {
        return [{ decision, similarity: 0.9 }];
      }
    }
    class FakeEmbedder implements Embedder {
      readonly dimension = 3;
      async embed(req: EmbedRequest): Promise<EmbedResult> {
        return {
          embeddings: req.texts.map(() => [1, 0, 0]),
          model: 'fake',
          inputTokens: 0,
          costUsd: 0,
        };
      }
    }

    // Without decisions: the model asking for search_decisions gets no such tool,
    // so nothing is recorded; with decisions it resolves and a DRIFT finding lands.
    const driftArgs = {
      category: 'DRIFT',
      severity: 'MEDIUM',
      confidence: 0.8,
      title: 'api imports db directly',
      body: 'Violates the repository-interface decision.',
      location: { path: 'apps/api/x.ts', line: 3 },
      decisionId: decision.id,
      evidence: [{ path: 'apps/api/x.ts', startLine: 3, quote: "import { db } from '@repo/db';" }],
    };
    const { getModel } = makeGetModel([
      tool('c1', TOOL_NAMES.searchDecisions, { query: 'api importing db' }),
      tool('c2', TOOL_NAMES.reportFinding, driftArgs),
      { finish: 'stop' },
    ]);

    const result = await runReview(baseInput, {
      getModel,
      codeGraph: new FakeCodeGraph(IMPACT),
      workspace: new FakeWorkspace(),
      decisions: {
        repo: new FakeDecisions() as unknown as DecisionRepository,
        embedder: new FakeEmbedder(),
        orgId: 'org',
        repoId: 'repo',
      },
    });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].category).toBe('DRIFT');
    expect(result.findings[0].decisionId).toBe(decision.id);
  });
});
