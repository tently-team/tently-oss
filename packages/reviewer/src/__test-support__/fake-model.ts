/**
 * Shared fake-model/fake-port test support for `plan.test.ts`, `investigate.test.ts`,
 * and `orchestrate.test.ts`. Not itself a test file (doesn't match Vitest's
 * `*.test.ts` glob), so it doesn't run — it's imported by the ones that do.
 *
 * The scripted model mirrors `reviewer.test.ts`'s `makeGetModel` (provider-free
 * AI SDK V4 model, the exact seam `bench` replays against) and generalizes it to
 * also drive `generateObject` calls (indexer.test.ts's `getModelReturning`
 * pattern): a turn either requests tool calls (`toolTurn`) or resolves an
 * object/array response (`objectTurn`) by returning it as JSON text.
 */
import type {
  CallAttribution,
  ChangedSymbolsResult,
  CodeGraph,
  GrepHit,
  GrepQuery,
  ImpactQuery,
  ImpactResult,
  ModelTier,
  ReadRange,
  ReviewPreamble,
  SymbolContextResult,
  SymbolSearchResult,
  TraceResult,
  WorkspaceReader,
} from '@repo/core';
import { reviewPreambleSchema } from '@repo/core';
import type { LanguageModel } from 'ai';
import type { GetModel } from '../reviewer.js';

const ZERO_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, reasoning: 0 },
  totalTokens: 0,
};

/** One scripted model turn: tool calls, or a structured object/array response. */
export interface ScriptedTurn {
  text?: string;
  toolCalls?: { toolCallId: string; toolName: string; input: unknown }[];
  /** When set, returned as JSON text — drives a `generateObject`/`generateText` call. */
  object?: unknown;
  finish?: 'stop' | 'tool-calls';
  /**
   * When set, thrown instead of returning a result — e.g. a scripted
   * `ContextBudgetExceeded` to exercise the context-budget retry/degrade
   * paths in `investigate.ts` without a real model or a real budget.
   */
  throwError?: unknown;
  /** Reported token usage for this turn; defaults to all-zero (`ZERO_USAGE`). */
  usage?: { inputTokens: number; outputTokens: number };
}

/** A turn that requests one tool call. */
export function toolTurn(id: string, name: string, args: unknown): ScriptedTurn {
  return { finish: 'tool-calls', toolCalls: [{ toolCallId: id, toolName: name, input: args }] };
}

/** A turn that resolves a structured object (the last turn of an `output: 'object'` call). */
export function objectTurn(object: unknown): ScriptedTurn {
  return { object, finish: 'stop' };
}

/**
 * A turn that resolves an `output: 'array'` `generateObject` call (`planReview`,
 * `synthesize`) — the AI SDK wraps array output as `{ elements: [...] }` on the
 * wire since most models can't generate a bare JSON array directly.
 */
export function arrayTurn(elements: unknown[]): ScriptedTurn {
  return { object: { elements }, finish: 'stop' };
}

export interface ScriptedModel {
  getModel: GetModel;
  // biome-ignore lint/suspicious/noExplicitAny: recorded provider call options.
  calls: any[];
  tiers: ModelTier[];
  attributions: (CallAttribution | undefined)[];
}

/**
 * A `getModel` factory backed by a scripted, provider-free AI SDK model. Each
 * `doGenerate` call (whether from `generateText`'s tool loop or a
 * `generateObject` call) consumes the next scripted turn in order and records
 * the call so tests can assert on prompts, tiers, and attribution/stage.
 */
export function makeScriptedGetModel(script: ScriptedTurn[]): ScriptedModel {
  // biome-ignore lint/suspicious/noExplicitAny: recorded provider call options.
  const calls: any[] = [];
  const tiers: ModelTier[] = [];
  const attributions: (CallAttribution | undefined)[] = [];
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
      if (next.throwError !== undefined) {
        throw next.throwError;
      }
      // biome-ignore lint/suspicious/noExplicitAny: V4 content parts.
      const content: any[] = [];
      if (next.object !== undefined) {
        content.push({ type: 'text', text: JSON.stringify(next.object) });
      } else if (next.text) {
        content.push({ type: 'text', text: next.text });
      }
      for (const tc of next.toolCalls ?? []) {
        content.push({
          type: 'tool-call',
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          input: JSON.stringify(tc.input),
        });
      }
      const unified = next.finish ?? (next.toolCalls?.length ? 'tool-calls' : 'stop');
      const usage = next.usage
        ? {
            inputTokens: {
              total: next.usage.inputTokens,
              noCache: next.usage.inputTokens,
              cacheRead: 0,
              cacheWrite: 0,
            },
            outputTokens: { total: next.usage.outputTokens, reasoning: 0 },
            totalTokens: next.usage.inputTokens + next.usage.outputTokens,
          }
        : ZERO_USAGE;
      return {
        content,
        finishReason: { unified, raw: undefined },
        usage,
        warnings: [],
      };
    },
    async doStream() {
      throw new Error('not used');
    },
  };
  const getModel: GetModel = (tier, attribution) => {
    tiers.push(tier);
    attributions.push(attribution);
    return model as unknown as LanguageModel;
  };
  return { getModel, calls, tiers, attributions };
}

/** Minimal `CodeGraph` fake — every method returns an empty-but-schema-valid result by default. */
export class FakeCodeGraph implements CodeGraph {
  readonly impactQueries: ImpactQuery[] = [];
  constructor(private readonly impactResult?: ImpactResult) {}
  async impact(query: ImpactQuery): Promise<ImpactResult> {
    this.impactQueries.push(query);
    return (
      this.impactResult ?? {
        target: { uid: query.uid ?? '', name: query.name ?? '', kind: 'Function', filePath: '' },
        direction: query.direction ?? 'upstream',
        impacted: [],
        risk: 'LOW',
        epistemic: 'UNKNOWN',
        boundaries: [],
      }
    );
  }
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

/** Minimal `WorkspaceReader` fake. */
export class FakeWorkspace implements WorkspaceReader {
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

/** A schema-valid, empty-by-default `ReviewPreamble`, overridable per test. */
export function fakePreamble(overrides: Partial<ReviewPreamble> = {}): ReviewPreamble {
  return reviewPreambleSchema.parse({
    changedExportedSymbols: [],
    affectedProcesses: [],
    risk: 'LOW',
    preSeededCandidates: [],
    candidateDecisions: [],
    fileChanges: [],
    strippedDiff: '',
    strippedPaths: [],
    ...overrides,
  });
}
