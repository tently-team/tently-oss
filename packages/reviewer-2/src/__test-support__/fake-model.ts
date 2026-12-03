/**
 * Scripted, provider-free AI SDK `LanguageModel` for driving the SDK-owned tool
 * loop in tests. Not itself a test file (doesn't match Vitest's `*.test.ts`
 * glob), so it doesn't run — it's imported by `agent-loop.test.ts` and
 * `reviewer.test.ts`.
 *
 * Mirrors the seam `@repo/reviewer`'s `__test-support__/fake-model.ts` uses: a
 * V4 (`@ai-sdk/provider`) model stub whose `doGenerate` pops the next scripted
 * turn and emits content parts (text and/or `tool-call` parts). Fed into
 * `generateText`, the SDK then EXECUTES the real tools (our execute-ful wrappers)
 * and loops, exactly as production does. Every provider call is recorded so tests
 * can assert on the prompt and the offered tool set.
 */

import type { LanguageModel } from 'ai';

/** All-zero usage in the nested V4 (`LanguageModelV4Usage`) shape. */
const ZERO_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, reasoning: 0 },
  totalTokens: 0,
};

/** One scripted model turn: emit text and/or tool calls, with a finish reason. */
export interface ScriptedTurn {
  text?: string;
  toolCalls?: { toolName: string; input: unknown; toolCallId?: string }[];
  finish?: 'stop' | 'tool-calls';
  /** Reported token usage for this turn; defaults to all-zero (`ZERO_USAGE`). */
  usage?: { inputTokens: number; outputTokens: number };
}

/** A turn that requests a single tool call. */
export function toolTurn(
  toolName: string,
  input: unknown,
  opts: { toolCallId?: string; usage?: { inputTokens: number; outputTokens: number } } = {},
): ScriptedTurn {
  return {
    finish: 'tool-calls',
    toolCalls: [{ toolName, input, toolCallId: opts.toolCallId }],
    usage: opts.usage,
  };
}

/** A turn that emits final text and stops (no tool calls). */
export function textTurn(
  text: string,
  usage?: { inputTokens: number; outputTokens: number },
): ScriptedTurn {
  return { finish: 'stop', text, usage };
}

export interface ScriptedModel {
  model: LanguageModel;
  /** Recorded `doGenerate` options, one per model turn (prompt, tools, …). */
  // biome-ignore lint/suspicious/noExplicitAny: recorded provider call options.
  calls: any[];
}

function toUsage(usage?: { inputTokens: number; outputTokens: number }) {
  if (!usage) return ZERO_USAGE;
  return {
    inputTokens: {
      total: usage.inputTokens,
      noCache: usage.inputTokens,
      cacheRead: 0,
      cacheWrite: 0,
    },
    outputTokens: { total: usage.outputTokens, reasoning: 0 },
    totalTokens: usage.inputTokens + usage.outputTokens,
  };
}

/**
 * A scripted, provider-free AI SDK model. Each `doGenerate` call (driven by
 * `generateText`'s tool loop) consumes the next scripted turn in order and
 * records the call. When the script is exhausted, it emits an empty `stop` turn
 * so an over-driven loop terminates cleanly.
 */
export function makeModel(script: ScriptedTurn[]): ScriptedModel {
  // biome-ignore lint/suspicious/noExplicitAny: recorded provider call options.
  const calls: any[] = [];
  let index = 0;
  let callId = 0;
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
        callId += 1;
        content.push({
          type: 'tool-call',
          toolCallId: tc.toolCallId ?? `call-${callId}`,
          toolName: tc.toolName,
          input: JSON.stringify(tc.input),
        });
      }
      const unified = next.finish ?? (next.toolCalls?.length ? 'tool-calls' : 'stop');
      return {
        content,
        finishReason: { unified, raw: undefined },
        usage: toUsage(next.usage),
        warnings: [],
      };
    },
    async doStream() {
      throw new Error('not used');
    },
  };
  return { model: model as unknown as LanguageModel, calls };
}

/** Tool names offered on a recorded `doGenerate` call (test-5 conditional-tools assertion). */
// biome-ignore lint/suspicious/noExplicitAny: reads into recorded provider call options.
export function offeredToolNames(call: any): string[] {
  return (call?.tools ?? []).map((t: { name: string }) => t.name);
}
