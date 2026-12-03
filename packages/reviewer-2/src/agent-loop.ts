/**
 * AgentLoop — the tool-use loop. A faithful port of the original Python reviewer's
 * `agentic/agent_loop.py` in *behavior*, but the multi-step loop itself is
 * owned by the Vercel AI SDK's `generateText` (production-grade: the SDK builds
 * the provider-correct assistant/tool messages, executes tools, feeds results
 * back, and stops on `stopWhen`). Our `Tool`s become execute-ful AI SDK tools —
 * each `execute` delegates to `Tool.invoke` and returns the same `{summary,data}`
 * / `{summary,error}` payload the Python loop fed back.
 *
 * We still surface the Python `AgentLoopResult` metrics (iterations,
 * `toolCallsByName`, token totals, `terminatedByMaxIter`), derived from the SDK's
 * per-step results. The model is injected (`LanguageModel`), so this package
 * depends only on `ai`, never a provider SDK, and cost/telemetry rides on the
 * injected model's middleware.
 */

import { type LanguageModel, type ToolSet, generateText, jsonSchema, stepCountIs, tool } from 'ai';
import type { Tool } from './tools/base.js';

/** Final state after the loop terminates — mirrors the Python reviewer's `AgentLoopResult`. */
export interface AgentLoopResult {
  finalText: string;
  iterations: number;
  toolCallsMade: number;
  toolCallsByName: Record<string, number>;
  terminatedByMaxIter: boolean;
  totalInputTokens: number;
  totalOutputTokens: number;
}

/** Default hard cap on model turns (the Python `AgentLoop` used 10; raised to give
 * the agent room to trace callers via query_impact_zone before concluding). */
export const DEFAULT_MAX_ITERATIONS = 15;
/** Default per-call output-token ceiling (cost guard). */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
/** Retries per model call (10 attempts total) — matches the host reviewer's setting. */
export const DEFAULT_MAX_RETRIES = 9;
/** Extra model turns after the cap fires, in which the agent reports what it found. */
export const WRAP_UP_STEPS = 2;
/** Extra model turns after the {@link AgentLoopOptions.beforeFinish} check, to report and summarize. */
export const CHECK_STEPS = 3;

export interface AgentLoopOptions {
  /** Injected AI SDK model (cost/telemetry middleware already applied by the host). */
  model: LanguageModel;
  tools: Tool[];
  system?: string;
  /** Hard turn cap. Defaults to {@link DEFAULT_MAX_ITERATIONS}. */
  maxIterations?: number;
  /** Per-call output-token ceiling. Defaults to {@link DEFAULT_MAX_OUTPUT_TOKENS}. */
  maxOutputTokens?: number;
  /** Retries per model call. Defaults to {@link DEFAULT_MAX_RETRIES}. */
  maxRetries?: number;
  /** Sampling temperature. Defaults to 0. */
  temperature?: number;
  /**
   * Sent as a user message when the cap fires while the model still wants tools, and
   * the loop then runs up to {@link WRAP_UP_STEPS} more turns, so the work done so far
   * still produces a result. Appended rather than edited in: the system prompt, the
   * tools and every earlier message stay byte-identical, which keeps the prompt cache
   * and the model's earlier thinking valid. Without it the loop just stops.
   */
  wrapUp?: string;
  /**
   * Sent as a user message once the model concludes on its own, and the loop then
   * runs up to {@link CHECK_STEPS} more turns so it can act on it (report what the
   * check turns up) and summarize again. When the cap fired instead, it rides along
   * with {@link wrapUp}. Appended like the wrap-up, so the cache stays valid.
   */
  beforeFinish?: string;
}

export class AgentLoop {
  private readonly model: LanguageModel;
  private readonly system?: string;
  private readonly maxIterations: number;
  private readonly maxOutputTokens: number;
  private readonly maxRetries: number;
  private readonly temperature: number;
  private readonly toolSet: ToolSet;
  private readonly wrapUp?: string;
  private readonly beforeFinish?: string;

  constructor(options: AgentLoopOptions) {
    if (options.tools.length === 0) throw new Error('AgentLoop requires at least one tool');
    this.model = options.model;
    this.system = options.system;
    this.maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    this.maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.temperature = options.temperature ?? 0;
    this.toolSet = toToolSet(options.tools);
    this.wrapUp = options.wrapUp;
    this.beforeFinish = options.beforeFinish;
  }

  /** Run the loop from the given user message until the model stops or the cap fires. */
  async run(userMessage: string): Promise<AgentLoopResult> {
    const settings = {
      model: this.model,
      system: this.system,
      tools: this.toolSet,
      toolChoice: 'auto' as const,
      maxOutputTokens: this.maxOutputTokens,
      maxRetries: this.maxRetries,
      temperature: this.temperature,
    };
    const result = await generateText({
      ...settings,
      prompt: userMessage,
      stopWhen: stepCountIs(this.maxIterations),
    });
    // `max_steps` when the cap fired while the model still wanted to call tools;
    // otherwise the model concluded on its own.
    const terminatedByMaxIter =
      result.steps.length >= this.maxIterations && result.finishReason === 'tool-calls';

    let steps = result.steps;
    let finalText = result.text ?? '';
    // One more turn: the wrap-up when the cap fired (plus the finishing check, if
    // any), or just the finishing check when the model concluded on its own.
    const followUp = terminatedByMaxIter
      ? this.wrapUp && [this.wrapUp, this.beforeFinish].filter(Boolean).join('\n\n')
      : this.beforeFinish;
    if (followUp) {
      const more = await generateText({
        ...settings,
        messages: [
          { role: 'user', content: userMessage },
          // Every step's messages; `result.response` holds only the final step's.
          ...result.responseMessages,
          { role: 'user', content: followUp },
        ],
        stopWhen: stepCountIs(terminatedByMaxIter ? WRAP_UP_STEPS : CHECK_STEPS),
      });
      steps = [...steps, ...more.steps];
      finalText = more.text || finalText;
    }

    // Derive the Python-shaped metrics from the SDK's per-step results.
    const toolCallsByName: Record<string, number> = {};
    let toolCallsMade = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    for (const step of steps) {
      for (const call of step.toolCalls) {
        toolCallsMade += 1;
        toolCallsByName[call.toolName] = (toolCallsByName[call.toolName] ?? 0) + 1;
      }
      totalInputTokens += step.usage.inputTokens ?? 0;
      totalOutputTokens += step.usage.outputTokens ?? 0;
    }
    return {
      finalText,
      iterations: steps.length,
      toolCallsMade,
      toolCallsByName,
      terminatedByMaxIter,
      totalInputTokens,
      totalOutputTokens,
    };
  }
}

/**
 * Convert this package's `Tool`s into an AI SDK `ToolSet` with an `execute` that
 * delegates to `Tool.invoke`. The returned payload mirrors the Python loop's
 * `_dispatch`: `{summary, data}` on success, `{summary, error}` on graceful
 * failure. A thrown `invoke` is caught and returned as `{error}` so a bad tool
 * can never abort the review.
 */
function toToolSet(tools: Tool[]): ToolSet {
  const set: ToolSet = {};
  for (const t of tools) {
    set[t.name] = tool({
      description: t.description,
      inputSchema: jsonSchema(t.inputSchema),
      execute: async (args) => {
        try {
          const r = await t.invoke((args ?? {}) as Record<string, unknown>);
          return r.error != null
            ? { summary: r.summary, error: r.error }
            : { summary: r.summary, data: r.data };
        } catch (e) {
          return { error: (e as Error).message };
        }
      },
    });
  }
  return set;
}
