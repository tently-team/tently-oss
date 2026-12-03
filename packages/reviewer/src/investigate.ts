/**
 * `investigate` — the orchestrator's investigator stage: a bounded mini-loop
 * that resolves exactly one `Hypothesis` (`@repo/core`) into one
 * `EvidencePacket`, in a fresh context containing ONLY that hypothesis, its
 * target hunks, the whole-diff per-file change summary (the cross-hunk guard
 * material), its decision texts, and its tools.
 *
 * A narrower cousin of `runReview`'s tool loop (`reviewer.ts`): same
 * untrusted-content fencing (`wrapUntrusted`) and tool-result truncation
 * discipline, reused rather than reimplemented. Two hard budgets are enforced
 * in code, not left to the model: `maxToolCalls` (default 8) and `maxTurns`
 * (default 4). Whichever is hit first stops the gathering loop — but the
 * investigator ALWAYS still emits a valid packet: a separate, forced
 * `generateObject` call asks for the final packet regardless of how the loop
 * ended. Raw tool output never leaves this module; only the packet does.
 */
import type {
  CallAttribution,
  CodeGraph,
  GrepQuery,
  Hypothesis,
  ImpactQuery,
  ModelTier,
  PreambleCandidateDecision,
  PreambleFileChange,
  ReadRange,
  WorkspaceReader,
} from '@repo/core';
import {
  ContextBudgetExceeded,
  type EvidencePacket,
  evidencePacketSchema,
  evidencePacketWireSchema,
} from '@repo/core';
import {
  type LanguageModel,
  type StopCondition,
  type ToolSet,
  generateObject,
  generateText,
  jsonSchema,
  stepCountIs,
  tool,
} from 'ai';
import { DEFAULT_MAX_EVIDENCE_LOG_TOKENS, compactEvidenceLog } from './compaction.js';
import type { GetModel } from './reviewer.js';
import {
  DEFAULT_MODEL_MAX_RETRIES,
  str,
  strArray,
  toolError,
  truncate,
  wrapUntrusted,
} from './reviewer.js';

/** The JSON Schema shape the model sees for a tool's parameters. */
type JsonSchema = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Tuning constants
// ---------------------------------------------------------------------------

/** Hard cap on tool calls across the whole gathering loop. */
export const DEFAULT_MAX_TOOL_CALLS = 8;
/** Hard cap on assistant turns in the gathering loop. */
export const DEFAULT_MAX_TURNS = 4;
/**
 * Per-call output-token ceiling applied to every model generation (both the
 * gathering loop's tool-calling turns and the final structured emit). Doubled
 * from the original 4096 for the same reason as `plan.ts`'s
 * `DEFAULT_PLAN_MAX_TOKENS`: the judge tier's reasoning spend is drawn from
 * this same ceiling, and a tight one risks `generateObject` throwing
 * `NoObjectGeneratedError` on the final emit. Kept lower than plan/synthesize's
 * one-shot ceilings because this fires per hypothesis (up to 8) across up to
 * `DEFAULT_MAX_TURNS` turns each, so the worst-case cost multiplies more. A
 * final-emit throw that isn't `ContextBudgetExceeded` (see `emitPacket`'s
 * try/catch below, which only handles that one case) propagates out of
 * `investigate` — but the orchestrator's `Promise.allSettled` over
 * investigators (`orchestrate.ts`) already isolates a rejected one to a
 * degraded `uncertain` packet rather than crashing the whole review, so this
 * bump is pure prevention, not a crash fix.
 */
export const DEFAULT_MAX_COMPLETION_TOKENS = 8192;
/** Cap on repo-derived text a single `read_file`/`grep` result feeds back to the model. */
export const DEFAULT_MAX_TOOL_RESULT_CHARS = 20_000;
/** Hard line cap on `read_file` results, independent of the char cap. */
export const READ_FILE_MAX_LINES = 200;
/** Default window around an explicit `line` when no explicit range is given. */
export const READ_FILE_DEFAULT_WINDOW = 20;
/** Hard cap on `grep` matches, regardless of what the model asks for. */
export const GREP_MAX_RESULTS = 30;
/** Hard cap on `query_impact_zone` impacted symbols returned (a total count accompanies it). */
export const IMPACT_ZONE_TOP_N = 15;

/** Tool names, referenced by the definitions and the prompt. */
export const INVESTIGATOR_TOOL_NAMES = {
  symbolContext: 'symbol_context',
  tracePath: 'trace_path',
  graphSearch: 'graph_search',
  queryImpactZone: 'query_impact_zone',
  readFile: 'read_file',
  grep: 'grep',
} as const;

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface InvestigateInput {
  hypothesis: Hypothesis;
}

export interface InvestigateDeps {
  getModel: GetModel;
  codeGraph: CodeGraph;
  workspace: WorkspaceReader;
  /** System prompt text. Source of truth is `prompts/investigate-system.md`. */
  systemPrompt: string;
  /** The whole-diff per-file change summary — the cross-hunk guard material. */
  fileChanges: PreambleFileChange[];
  /** Resolved decision texts; filtered to `hypothesis.materials.decisionIds` internally. */
  decisions: PreambleCandidateDecision[];
  attribution?: CallAttribution;
  /** Model tier the investigator runs on. Defaults to `'classification'`. */
  tier?: ModelTier;
  maxToolCalls?: number;
  maxTurns?: number;
  maxTokens?: number;
  maxToolResultChars?: number;
  /** Token ceiling applied to the evidence log before the forced final call. */
  maxEvidenceLogTokens?: number;
}

/**
 * One notable context-budget event surfaced by an investigator. Aggregated by
 * the orchestrator (`orchestrate.ts`) into `OrchestratedReviewResult.budgetEvents`,
 * which is what the worker's `summarizeReview` (Task 0) reports on. `type` is
 * a plain string (not a union) so new event kinds never require a schema bump
 * on the wire-facing aggregation type.
 */
export interface BudgetEvent {
  type: string;
}

/** The packet plus loop metadata — mirrors `ReviewResult`'s "result + a little loop metadata" shape. */
export interface InvestigateResult {
  packet: EvidencePacket;
  /** Assistant turns consumed in the tool-gathering loop (excludes the final forced emission call). */
  turns: number;
  /** Tool names invoked, in call order. */
  toolCallLog: string[];
  /** Tokens consumed across the gathering call and the final emission call (0 for any call skipped/failed on budget). */
  usage: { inputTokens: number; outputTokens: number };
  /** Context-budget events encountered while resolving this hypothesis, in the order they occurred. */
  budgetEvents: BudgetEvent[];
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const symbolContextParams: JsonSchema = {
  type: 'object',
  properties: {
    uid: { type: 'string', description: 'Preferred: stable graph uid of the target symbol.' },
    name: { type: 'string', description: 'Symbol name, when the uid is unknown.' },
    filePath: { type: 'string', description: 'Repo-relative path, to disambiguate a bare name.' },
    kind: { type: 'string', description: 'Symbol kind (Function, Method, Class, …).' },
  },
  additionalProperties: false,
};

const tracePathParams: JsonSchema = {
  type: 'object',
  properties: {
    from: symbolContextParams,
    to: symbolContextParams,
  },
  required: ['from', 'to'],
  additionalProperties: false,
};

const graphSearchParams: JsonSchema = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'Free-text query over symbols and execution flows.' },
  },
  required: ['query'],
  additionalProperties: false,
};

const queryImpactZoneParams: JsonSchema = {
  type: 'object',
  properties: {
    uid: { type: 'string', description: 'Preferred: stable graph uid of the target symbol.' },
    name: { type: 'string', description: 'Symbol name, when the uid is unknown.' },
    filePath: { type: 'string', description: 'Repo-relative path, to disambiguate a bare name.' },
    kind: { type: 'string', description: 'Symbol kind (Function, Method, Class, …).' },
    direction: {
      type: 'string',
      enum: ['upstream', 'downstream'],
      description:
        'upstream = callers/dependants (regression-relevant, default); downstream = deps.',
    },
    maxDepth: { type: 'integer', minimum: 1, description: 'Max relationship depth to traverse.' },
  },
  additionalProperties: false,
};

const readFileParams: JsonSchema = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Repo-relative file path.' },
    line: {
      type: 'integer',
      minimum: 1,
      description:
        'A line of interest; without startLine/endLine you get a ±20-line window around it.',
    },
    startLine: {
      type: 'integer',
      minimum: 1,
      description: '1-based inclusive explicit start line.',
    },
    endLine: { type: 'integer', minimum: 1, description: '1-based inclusive explicit end line.' },
  },
  required: ['path'],
  additionalProperties: false,
};

const grepParams: JsonSchema = {
  type: 'object',
  properties: {
    pattern: { type: 'string', description: 'Regex or literal pattern to search for.' },
    pathGlobs: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional path globs to restrict the search.',
    },
  },
  required: ['pattern'],
  additionalProperties: false,
};

/** Mutable state the tools read/write during one investigator's gathering loop. */
interface ToolContext {
  codeGraph: CodeGraph;
  workspace: WorkspaceReader;
  maxToolResultChars: number;
  /** Compact audit trail fed into the final forced packet-emission call. */
  log: string[];
  /** Tool names invoked, in call order — surfaced on `InvestigateResult`. */
  toolCallLog: string[];
}

function toImpactQuery(args: Record<string, unknown> | undefined): ImpactQuery {
  const a = args ?? {};
  return {
    uid: str(a.uid),
    name: str(a.name),
    filePath: str(a.filePath),
    kind: str(a.kind),
  };
}

function buildTools(ctx: ToolContext): ToolSet {
  const record = (name: string, argsSummary: string, resultText: string): void => {
    ctx.toolCallLog.push(name);
    ctx.log.push(`### ${name}(${argsSummary})\n${resultText}`);
  };

  return {
    [INVESTIGATOR_TOOL_NAMES.symbolContext]: tool({
      description:
        'Direct callers/callees and process participation for one symbol. Prefer this over ' +
        'query_impact_zone when you just need "what touches this" at depth 1.',
      inputSchema: jsonSchema<Record<string, unknown>>(symbolContextParams),
      execute: async (args) => {
        const query = toImpactQuery(args as Record<string, unknown>);
        if (!query.uid && !query.name) {
          const err = toolError('symbol_context requires a uid or a name');
          record(INVESTIGATOR_TOOL_NAMES.symbolContext, JSON.stringify(args), err);
          return err;
        }
        const result = await ctx.codeGraph.symbolContext(query);
        const text = JSON.stringify(result);
        record(INVESTIGATOR_TOOL_NAMES.symbolContext, JSON.stringify(args), text);
        return text;
      },
    }),
    [INVESTIGATOR_TOOL_NAMES.tracePath]: tool({
      description: 'Shortest directed path between two symbols over call/containment edges.',
      inputSchema: jsonSchema<Record<string, unknown>>(tracePathParams),
      execute: async (args) => {
        const a = args as { from?: Record<string, unknown>; to?: Record<string, unknown> };
        const from = toImpactQuery(a.from);
        const to = toImpactQuery(a.to);
        if ((!from.uid && !from.name) || (!to.uid && !to.name)) {
          const err = toolError('trace_path requires a uid or name for both `from` and `to`');
          record(INVESTIGATOR_TOOL_NAMES.tracePath, JSON.stringify(args), err);
          return err;
        }
        const result = await ctx.codeGraph.trace(from, to);
        const text = JSON.stringify(result);
        record(INVESTIGATOR_TOOL_NAMES.tracePath, JSON.stringify(args), text);
        return text;
      },
    }),
    [INVESTIGATOR_TOOL_NAMES.graphSearch]: tool({
      description: 'Free-text search over the graph symbols and execution flows.',
      inputSchema: jsonSchema<Record<string, unknown>>(graphSearchParams),
      execute: async (args) => {
        const query = str((args as Record<string, unknown>).query);
        if (!query) {
          const err = toolError('graph_search requires a non-empty query');
          record(INVESTIGATOR_TOOL_NAMES.graphSearch, JSON.stringify(args), err);
          return err;
        }
        const result = await ctx.codeGraph.search(query);
        const text = JSON.stringify(result);
        record(INVESTIGATOR_TOOL_NAMES.graphSearch, JSON.stringify(args), text);
        return text;
      },
    }),
    [INVESTIGATOR_TOOL_NAMES.queryImpactZone]: tool({
      description:
        'Blast radius of a symbol. Returns up to 15 impacted symbols plus a total count. A ' +
        '0-callers result is never proof of safety — corroborate with grep.',
      inputSchema: jsonSchema<Record<string, unknown>>(queryImpactZoneParams),
      execute: async (args) => {
        const a = args as Record<string, unknown>;
        const query: ImpactQuery = {
          ...toImpactQuery(a),
          direction: a.direction === 'downstream' ? 'downstream' : undefined,
          maxDepth: typeof a.maxDepth === 'number' ? a.maxDepth : undefined,
        };
        if (!query.uid && !query.name) {
          const err = toolError('query_impact_zone requires a uid or a name');
          record(INVESTIGATOR_TOOL_NAMES.queryImpactZone, JSON.stringify(args), err);
          return err;
        }
        const result = await ctx.codeGraph.impact(query);
        const totalImpacted = result.impacted.length;
        const text = JSON.stringify({
          ...result,
          impacted: result.impacted.slice(0, IMPACT_ZONE_TOP_N),
          totalImpacted,
        });
        record(INVESTIGATOR_TOOL_NAMES.queryImpactZone, JSON.stringify(args), text);
        return text;
      },
    }),
    [INVESTIGATOR_TOOL_NAMES.readFile]: tool({
      description:
        'Read a file, or a line range, from the checked-out repo under review. Without an ' +
        'explicit range you get a ±20-line window around `line`. Hard-capped at 200 lines — ' +
        'pass an explicit startLine/endLine to read more.',
      inputSchema: jsonSchema<Record<string, unknown>>(readFileParams),
      execute: async (args) => {
        const a = args as Record<string, unknown>;
        const path = str(a.path);
        if (!path) {
          const err = toolError('read_file requires a non-empty path');
          record(INVESTIGATOR_TOOL_NAMES.readFile, JSON.stringify(args), err);
          return err;
        }
        const hasExplicitRange = typeof a.startLine === 'number' && typeof a.endLine === 'number';
        const line = typeof a.line === 'number' ? a.line : undefined;
        let range: ReadRange | undefined;
        if (hasExplicitRange) {
          range = { startLine: a.startLine as number, endLine: a.endLine as number };
        } else if (line !== undefined) {
          range = {
            startLine: Math.max(1, line - READ_FILE_DEFAULT_WINDOW),
            endLine: line + READ_FILE_DEFAULT_WINDOW,
          };
        }
        const raw = await ctx.workspace.readFile(path, range);
        const rawLines = raw.split('\n');
        const cappedByLines = rawLines.length > READ_FILE_MAX_LINES;
        const lineCapped = cappedByLines ? rawLines.slice(0, READ_FILE_MAX_LINES).join('\n') : raw;
        const { text, truncated } = truncate(lineCapped, ctx.maxToolResultChars);
        const result = JSON.stringify({
          path,
          truncated: truncated || cappedByLines,
          note: cappedByLines
            ? `capped at ${READ_FILE_MAX_LINES} lines; pass an explicit startLine/endLine to read more`
            : undefined,
          content: wrapUntrusted(text, `contents of ${path}`),
        });
        record(INVESTIGATOR_TOOL_NAMES.readFile, JSON.stringify(args), result);
        return result;
      },
    }),
    [INVESTIGATOR_TOOL_NAMES.grep]: tool({
      description: `Search repository text for a pattern, capped at ${GREP_MAX_RESULTS} matches.`,
      inputSchema: jsonSchema<Record<string, unknown>>(grepParams),
      execute: async (args) => {
        const a = args as Record<string, unknown>;
        const pattern = str(a.pattern);
        if (!pattern) {
          const err = toolError('grep requires a non-empty pattern');
          record(INVESTIGATOR_TOOL_NAMES.grep, JSON.stringify(args), err);
          return err;
        }
        const query: GrepQuery = {
          pattern,
          pathGlobs: strArray(a.pathGlobs),
          maxResults: GREP_MAX_RESULTS,
        };
        const hits = await ctx.workspace.grep(query);
        const rendered = hits.map((h) => `${h.path}:${h.line}: ${h.text}`).join('\n');
        const { text, truncated } = truncate(rendered, ctx.maxToolResultChars);
        const result = JSON.stringify({
          matchCount: hits.length,
          truncated,
          matches: wrapUntrusted(text, 'grep matches from the repository'),
        });
        record(INVESTIGATOR_TOOL_NAMES.grep, JSON.stringify(args), result);
        return result;
      },
    }),
  };
}

// ---------------------------------------------------------------------------
// The investigator
// ---------------------------------------------------------------------------

/** Stops the gathering loop once the total tool-call budget across all steps is exhausted. */
function toolCallBudgetExceeded(max: number): StopCondition<ToolSet> {
  return ({ steps }) => steps.reduce((n, s) => n + s.toolCalls.length, 0) >= max;
}

/**
 * Compose the fresh, narrow context an investigator gets: cross-hunk guard
 * material + decisions + hypothesis.
 *
 * Ordered per long-context prompting guidance: the longform shared data (the
 * whole-diff change summary, identical across every investigator of one
 * review) leads, hypothesis-specific material follows, and the ask comes
 * last — the query-after-data shape measurably improves quality on data-rich
 * prompts, and keeping the shared block first keeps the volatile,
 * per-hypothesis tail at the end of the message.
 */
function buildUserMessage(
  hypothesis: Hypothesis,
  fileChanges: PreambleFileChange[],
  decisions: PreambleCandidateDecision[],
): string {
  const parts: string[] = [];
  const changeSummary = wrapUntrusted(
    fileChanges.map((f) => `${f.gist} (+${f.additions}/-${f.deletions})`).join('\n'),
    'the whole-diff change summary',
  );
  parts.push(
    `<file_changes>\nPer-file change summary for the WHOLE diff (cross-hunk guard — the PR may already fix an issue in a hunk you were not assigned):\n${changeSummary}\n</file_changes>`,
  );
  if (decisions.length > 0) {
    parts.push(
      `<decisions>\nRelevant decision text:\n${wrapUntrusted(
        decisions.map((d) => `[${d.id}] ${d.title}: ${d.rationale}`).join('\n'),
        'decision text',
      )}\n</decisions>`,
    );
  }
  const hypothesisLines = [
    `Hypothesis [${hypothesis.id}] (${hypothesis.category}):\n${hypothesis.statement}`,
    `Kill criteria: ${hypothesis.killCriteria}`,
    `Target hunks: ${hypothesis.targetHunks.length > 0 ? hypothesis.targetHunks.join(', ') : '(none listed)'}`,
  ];
  if (hypothesis.materials.symbols.length > 0) {
    hypothesisLines.push(`Symbols to start from: ${hypothesis.materials.symbols.join(', ')}`);
  }
  if (hypothesis.materials.files.length > 0) {
    hypothesisLines.push(`Files to start from: ${hypothesis.materials.files.join(', ')}`);
  }
  parts.push(`<hypothesis>\n${hypothesisLines.join('\n\n')}\n</hypothesis>`);
  parts.push(
    'Investigate this hypothesis using your tools, then conclude with an evidence packet.',
  );
  return parts.join('\n\n');
}

/** Build the final, forced prompt asking the investigator to emit its packet now. */
function buildFinalPrompt(hypothesis: Hypothesis, log: string[]): string {
  const parts: string[] = [];
  // The final packet emission is a SEPARATE model call from the gathering loop —
  // it does not carry the gathering conversation, so it must be re-told WHAT it
  // is concluding. Without the statement + kill criteria here the model has only
  // the hypothesis id and its gathered evidence, and (as seen in dogfood traces)
  // returns `uncertain` because it "doesn't know the exact claim" — sinking a
  // real finding at synthesis. Restate the hypothesis so the verdict is grounded.
  parts.push(
    `Conclude your investigation of hypothesis [${hypothesis.id}] (${hypothesis.category}) now.`,
  );
  parts.push(`Hypothesis: ${hypothesis.statement}`);
  parts.push(`Kill criteria (what would falsify it): ${hypothesis.killCriteria}`);
  parts.push(
    log.length > 0
      ? `Evidence you gathered:\n${log.join('\n\n')}`
      : 'You gathered no tool evidence for this hypothesis.',
  );
  parts.push(
    'Emit your final evidence packet: verdict (confirmed / refuted / uncertain, judged ' +
      'against the hypothesis and kill criteria above), confidence, evidence (quoted, with ' +
      'path and line), reasoning (≤150 words), and any surfacedConcerns.',
  );
  return parts.join('\n\n');
}

/** A degraded, but schema-valid, packet emitted when the context budget can't be worked around. */
function budgetExhaustedPacket(hypothesis: Hypothesis): EvidencePacket {
  return evidencePacketSchema.parse({
    hypothesisId: hypothesis.id,
    verdict: 'uncertain',
    confidence: 0,
    evidence: [],
    reasoning: 'budget exhausted — investigation could not be concluded within the context budget',
    surfacedConcerns: [],
  });
}

/**
 * Investigate one hypothesis: a bounded tool-gathering loop, then a forced
 * final call that always produces a valid `EvidencePacket` regardless of how
 * the loop ended (budget exhausted, model concluded early, or tool errors).
 *
 * Context-budget handling (layer 3 of the context-budget engine, see
 * `compaction.ts` for layer 3's structural piece and `orchestrate.ts` for
 * layer 4's global accounting): `@repo/llm`'s `buildLanguageModel` throws
 * `ContextBudgetExceeded` before sending any call that would overflow the
 * model's context window. Both calls below can throw it, and both are
 * handled without ever letting it escape this function:
 *
 *   - The gathering `generateText` call: caught, recorded as a budget event,
 *     and the function falls through to final packet emission using
 *     whatever `ctx.log` was accumulated before the throw (possibly empty).
 *   - The final `generateObject` call: caught once, the evidence log is
 *     recompacted to a quarter of its normal budget, and the call is retried
 *     exactly once. If it throws again, `investigate` does not rethrow — it
 *     returns `budgetExhaustedPacket`, an `uncertain`/confidence-0 packet,
 *     so one hypothesis running out of budget degrades gracefully rather
 *     than crashing the whole review.
 *
 * Any error that is not `ContextBudgetExceeded` propagates as before (e.g. up
 * to `orchestrate.ts`'s `Promise.allSettled` degradation).
 */
export async function investigate(
  hypothesis: Hypothesis,
  deps: InvestigateDeps,
): Promise<InvestigateResult> {
  const tier = deps.tier ?? 'classification';
  const attribution = { ...deps.attribution, stage: `investigate:${hypothesis.id}` };
  const maxToolCalls = deps.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const maxTurns = deps.maxTurns ?? DEFAULT_MAX_TURNS;
  const maxTokens = deps.maxTokens ?? DEFAULT_MAX_COMPLETION_TOKENS;
  const maxEvidenceLogTokens = deps.maxEvidenceLogTokens ?? DEFAULT_MAX_EVIDENCE_LOG_TOKENS;

  const relevantDecisions = deps.decisions.filter((d) =>
    hypothesis.materials.decisionIds.includes(d.id),
  );

  const ctx: ToolContext = {
    codeGraph: deps.codeGraph,
    workspace: deps.workspace,
    maxToolResultChars: deps.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS,
    log: [],
    toolCallLog: [],
  };
  const tools = buildTools(ctx);

  // Same model instance is reused across the two calls below when the model
  // factory returns a stable object per (tier, attribution) — most
  // implementations do, but neither call depends on that.
  const model: LanguageModel = deps.getModel(tier, attribution);

  const budgetEvents: BudgetEvent[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let turns = 0;

  try {
    const gathering = await generateText({
      model,
      system: deps.systemPrompt,
      prompt: buildUserMessage(hypothesis, deps.fileChanges, relevantDecisions),
      tools,
      toolChoice: 'auto',
      stopWhen: [stepCountIs(maxTurns), toolCallBudgetExceeded(maxToolCalls)],
      maxOutputTokens: maxTokens,
      maxRetries: DEFAULT_MODEL_MAX_RETRIES,
    });
    turns = gathering.steps.length;
    const gatheringUsage = gathering.totalUsage ?? gathering.usage;
    inputTokens += gatheringUsage.inputTokens ?? 0;
    outputTokens += gatheringUsage.outputTokens ?? 0;
  } catch (err) {
    if (!(err instanceof ContextBudgetExceeded)) throw err;
    // Gathering never finished, but whatever was recorded via tool calls
    // before the throw is still usable — fall through to final emission.
    budgetEvents.push({ type: 'gathering_budget_exceeded' });
  }

  // Proactive structural compaction: keep the forced final call's own input
  // bounded even when the gathering loop produced a huge evidence log.
  const { log: compactedLog, compacted } = compactEvidenceLog(ctx.log, maxEvidenceLogTokens);
  if (compacted) budgetEvents.push({ type: 'evidence_log_compacted' });

  // Use the provider-safe wire schema for structured output (Anthropic rejects
  // numeric min/max in `output_config.format.schema`), then clamp + re-validate
  // against the strict `evidencePacketSchema` in code below.
  const emitPacket = (log: string[]) =>
    generateObject({
      model: deps.getModel(tier, attribution),
      schema: evidencePacketWireSchema,
      system: deps.systemPrompt,
      prompt: buildFinalPrompt(hypothesis, log),
      maxOutputTokens: maxTokens,
      maxRetries: DEFAULT_MODEL_MAX_RETRIES,
    });

  let final: Awaited<ReturnType<typeof emitPacket>> | undefined;
  try {
    final = await emitPacket(compactedLog);
  } catch (err) {
    if (!(err instanceof ContextBudgetExceeded)) throw err;
    budgetEvents.push({ type: 'final_budget_exceeded' });
    // Retry exactly once against a much smaller evidence log.
    const { log: recompactedLog } = compactEvidenceLog(
      ctx.log,
      Math.floor(maxEvidenceLogTokens / 4),
    );
    try {
      final = await emitPacket(recompactedLog);
    } catch (retryErr) {
      if (!(retryErr instanceof ContextBudgetExceeded)) throw retryErr;
      budgetEvents.push({ type: 'investigator_budget_exhausted' });
    }
  }

  if (!final) {
    return {
      packet: budgetExhaustedPacket(hypothesis),
      turns,
      toolCallLog: ctx.toolCallLog,
      usage: { inputTokens, outputTokens },
      budgetEvents,
    };
  }

  inputTokens += final.usage.inputTokens ?? 0;
  outputTokens += final.usage.outputTokens ?? 0;

  const { object } = final;
  const packet: EvidencePacket = evidencePacketSchema.parse({
    verdict: object.verdict,
    // Clamp to [0,1] — the model can drift outside the (unsent) bound.
    confidence: Math.min(1, Math.max(0, object.confidence)),
    reasoning: object.reasoning,
    surfacedConcerns: object.surfacedConcerns,
    // Keep only evidence with a usable positive-int start line.
    evidence: object.evidence
      .map((e) => ({ ...e, startLine: Math.max(1, Math.trunc(e.startLine)) }))
      .filter((e) => Number.isFinite(e.startLine)),
    // The hypothesis id is contextually known — never trust the model's echo.
    hypothesisId: hypothesis.id,
  });

  return {
    packet,
    turns,
    toolCallLog: ctx.toolCallLog,
    usage: { inputTokens, outputTokens },
    budgetEvents,
  };
}
