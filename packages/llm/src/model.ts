/**
 * OpenRouter provider + cost middleware — the single place model traffic is
 * built. Every model handed out by `buildLanguageModel` is an AI SDK
 * `LanguageModel` (spec v4) wrapped with a `wrapGenerate` middleware that
 * records one `LlmTraceEvent` per call to the injected `CostSink`. That makes
 * cost attribution a property of the model, so every caller that drives it with
 * the AI SDK (`generateText`/`generateObject` in the reviewer and indexer)
 * records identically without needing to know about the sink.
 *
 * OpenRouter is reached through `@openrouter/ai-sdk-provider` (OpenAI-compatible
 * upstream, Anthropic `anthropic/*` slugs). The `ModelTier`→slug config is the
 * only seam, so a later provider swap is contained to this package.
 */

import { type OpenRouterProvider, createOpenRouter } from '@openrouter/ai-sdk-provider';
import {
  type CallAttribution,
  type ModelTier,
  type TokenUsage,
  checkContextBudget,
  computeCostUsd,
  estimateTokens,
  markLlmKeySource,
} from '@repo/core';
import { type LanguageModel, type LanguageModelMiddleware, wrapLanguageModel } from 'ai';
import type { LlmConfig } from './config.js';
import type { CostSink, KeySource } from './cost.js';
import {
  BACKUP_SERVED_METADATA,
  type KeyFailoverEvent,
  type PrimaryKeyBreaker,
  failoverLanguageModel,
} from './failover.js';
import type { LanguageModelV4 } from './org-key.js';

/** Only Anthropic models support the `cache_control` breakpoint OpenRouter forwards. */
function isAnthropicModel(model: string): boolean {
  return model.startsWith('anthropic/');
}

/** Build an OpenRouter provider from config (base URL + key + dashboard attribution). */
export function createOpenRouterProvider(config: LlmConfig): OpenRouterProvider {
  return createOpenRouter({
    apiKey: config.openRouterApiKey,
    baseURL: config.openRouterBaseUrl,
    // App attribution on the OpenRouter dashboard (was HTTP-Referer / X-Title).
    appName: config.appTitle,
    ...(config.appUrl ? { appUrl: config.appUrl } : {}),
  });
}

/**
 * Build a cost-tracking `LanguageModel` for a tier. The returned model records
 * an `LlmTraceEvent` (tokens, cost, attribution) to `sink` on every generate
 * call, so callers get cost attribution for free. Anthropic prompt caching is
 * enabled at the model level when configured (OpenRouter caches the eligible
 * prefix automatically, billing cache reads at ~0.1x input).
 */
export function buildLanguageModel(opts: {
  config: LlmConfig;
  sink: CostSink;
  tier: ModelTier;
  attribution?: CallAttribution;
  provider?: OpenRouterProvider;
  /**
   * Whose API key the provider bills — the platform's or the org's own (BYOK).
   * Recorded on every trace event so BYOK traffic is distinguishable in cost
   * reporting. Defaults to `platform`.
   */
  keySource?: KeySource;
  /**
   * The backup key's provider, for platform models: on a key failure the call
   * moves to it (`failover.ts`). Never set for a workspace's own key.
   */
  failover?: {
    provider: OpenRouterProvider;
    breaker: PrimaryKeyBreaker;
    onFailover?: (event: KeyFailoverEvent) => void;
  };
}): LanguageModel {
  const { config, sink, tier, attribution } = opts;
  const keySource = opts.keySource ?? 'platform';
  const slug = config.models[tier];
  const provider = opts.provider ?? createOpenRouterProvider(config);
  const enableCache = config.promptCache && isAnthropicModel(slug);
  const effort = config.reasoningEffort[tier];

  // OpenRouter's default sticky-routing key is derived from a hash of the
  // request messages. Two calls that share a long common prefix (e.g. the
  // same system prompt) but diverge afterwards (different investigator
  // hypotheses in the same review) hash differently and can land on
  // different upstream Anthropic endpoints — so the second call never sees
  // the first one's cache write, even dispatched seconds apart. Pinning
  // `session_id` to the review's trace id (shared by every stage/hypothesis
  // in one review, set once before any stage runs) forces them onto the same
  // endpoint so the cache is actually shared.
  const sessionId = attribution?.traceId;

  const settings = {
    // Return detailed token usage (incl. cached prompt tokens) so cost is priced
    // correctly and never silently zero.
    usage: { include: true },
    // Anthropic automatic prompt caching through OpenRouter: caches the eligible
    // prefix so the agent loop re-reads its system prompt + diff at reduced cost.
    ...(enableCache ? { cache_control: { type: 'ephemeral' } as const } : {}),
    ...(enableCache && sessionId ? { extraBody: { session_id: sessionId } } : {}),
    // Cap reasoning-token spend per tier (judge defaults to 'low'). Omitted when
    // unset, leaving the model at its provider default.
    ...(effort ? { reasoning: { effort } } : {}),
  };
  const primary = provider.chat(slug, settings);
  // Under the cost middleware: one model to the caller, whichever key serves it.
  const base = opts.failover
    ? failoverLanguageModel({
        primary: primary as LanguageModelV4,
        backup: opts.failover.provider.chat(slug, settings) as LanguageModelV4,
        breaker: opts.failover.breaker,
        onFailover: opts.failover.onFailover,
      })
    : primary;

  return wrapLanguageModel({
    model: base,
    middleware: costTrackingMiddleware({
      sink,
      tier,
      model: slug,
      attribution,
      contextLimit: config.contextWindow[tier],
      enableCache,
      temperature: config.temperature[tier],
      keySource,
    }),
  });
}

/**
 * Middleware that records one `LlmTraceEvent` per generate call, and — before
 * that — runs the pre-flight context-budget guard (`checkContextBudget` from
 * `@repo/core`). The guard estimates input tokens from the serialized prompt
 * and throws `ContextBudgetExceeded` synchronously when
 * `estimatedInputTokens + maxOutputTokens` would exceed the tier's context
 * window, *before* `doGenerate()` (and therefore the network call) ever runs.
 * That is what makes a provider 400 for "context length exceeded" impossible:
 * the caller gets a typed, synchronous throw instead of a failed request.
 *
 * The guard runs outside the telemetry `try/catch` below — a budget violation
 * must propagate to the caller, not be swallowed the way a telemetry-sink
 * failure is.
 *
 * Records after the model responds, mapping the AI SDK's v4 usage (cached
 * tokens broken out) into the neutral `TokenUsage`/cost shape. The recording
 * is wrapped so a telemetry failure never breaks the underlying model call.
 *
 * `transformParams` applies the tier's configured temperature (unless the caller
 * set one) and, when caching is enabled, places two explicit cache breakpoints:
 *
 *  1. on the system message — a reusable, content-addressed entry shared by
 *     independent calls with the same system prompt (e.g. different
 *     investigators in one review);
 *  2. on the last part of the last message — so each step of a tool loop reads
 *     the previous step's whole conversation from cache and writes only its new
 *     tail. Measured through OpenRouter, which routes our Sonnet traffic to Amazon
 *     Bedrock: the model-level `cache_control` flag passed to `provider.chat`
 *     (automatic caching) did NOT advance there — every step re-read only the
 *     system prompt and paid full price for the rest. With this breakpoint, steps
 *     2+ of a 4-step tool loop read ~99% of their input from cache (70% cheaper),
 *     and a real 9-step review dropped from $0.236 to $0.069.
 *
 * The breakpoint goes on the last *part*, not the whole message: a message-level
 * marker on a tool message is copied to every parallel tool result, which could
 * exceed Anthropic's limit of 4 breakpoints per request. This lives here (not in
 * `reviewer`, which must stay provider-agnostic) because it's a mechanical
 * rewrite of the resolved provider-level prompt, in the one place that already
 * owns caching config.
 */
function costTrackingMiddleware(opts: {
  sink: CostSink;
  tier: ModelTier;
  model: string;
  attribution?: CallAttribution;
  contextLimit: number;
  enableCache: boolean;
  temperature: number | undefined;
  keySource: KeySource;
}): LanguageModelMiddleware {
  const { sink, tier, model, attribution, contextLimit, enableCache, temperature, keySource } =
    opts;
  return {
    transformParams: async ({ params }) => {
      let next = params;

      // Apply the tier's configured temperature, but never override one the
      // caller set explicitly (the reviewer's `AgentLoop` passes its own). Both
      // this and the cache tagging below are mechanical rewrites of the resolved
      // provider params, which is why they live here rather than in each caller.
      if (temperature !== undefined && next.temperature === undefined) {
        next = { ...next, temperature };
      }

      if (!enableCache || !Array.isArray(next.prompt)) return next;
      let tagged = false;
      const prompt = next.prompt.map((message) => {
        if (tagged || message.role !== 'system' || message.providerOptions) return message;
        tagged = true;
        return {
          ...message,
          providerOptions: { openrouter: { cacheControl: { type: 'ephemeral' } } },
        };
      });
      const tailTagged = tagLastPart(prompt);
      return tagged || tailTagged ? { ...next, prompt } : next;
    },
    wrapGenerate: async ({ doGenerate, params }) => {
      const estimatedInputTokens = estimateTokens(JSON.stringify(params.prompt ?? ''));
      checkContextBudget({
        estimatedInputTokens,
        maxOutputTokens: params.maxOutputTokens ?? 0,
        contextLimit,
      });

      const startedAt = new Date();
      const start = performance.now();
      let result: Awaited<ReturnType<typeof doGenerate>>;
      try {
        result = await doGenerate();
      } catch (err) {
        // Say whose key failed, so a BYOK key problem isn't reported as ours
        // (`classifyFailure` in @repo/core reads it).
        markLlmKeySource(err, keySource);
        throw err;
      }
      const latencyMs = performance.now() - start;

      try {
        const usage = mapUsage(result.usage);
        // Prefer what the provider billed; fall back to the list-price estimate.
        const billed = billedCostUsd(result.providerMetadata);
        const costUsd = billed ?? computeCostUsd(usage, model);
        sink.record({
          model,
          tier,
          attribution: attribution ?? {},
          keySource,
          ...(servedByBackup(result.providerMetadata) ? { keyAccount: 'backup' as const } : {}),
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cachedInputTokens: usage.cachedInputTokens,
          cacheWriteTokens: usage.cacheWriteTokens ?? 0,
          costUsd,
          costSource: billed === null ? 'estimate' : 'provider',
          latencyMs,
          startedAt,
          input: safeInput(params),
          output: mapOutput(result),
        });
      } catch {
        // Telemetry must never break a real model call.
      }

      return result;
    },
    wrapStream: async ({ doStream }) => {
      try {
        return await doStream();
      } catch (err) {
        markLlmKeySource(err, keySource);
        throw err;
      }
    },
  };
}

/** V4 usage → neutral TokenUsage (uncached remainder + broken-out cache reads). */
/** A content part that may carry provider options (user text, tool result, …). */
interface TaggablePart {
  providerOptions?: Record<string, Record<string, unknown> | undefined>;
}

/**
 * Put a cache breakpoint on the last part of the last non-system message, in
 * place. Returns whether it tagged. Leaves a part that already has one alone.
 */
function tagLastPart(prompt: Array<{ role: string; content: unknown }>): boolean {
  const lastIndex = prompt.length - 1;
  const last = prompt[lastIndex];
  if (!last || last.role === 'system' || !Array.isArray(last.content) || last.content.length === 0)
    return false;
  const parts = [...(last.content as TaggablePart[])];
  const part = parts[parts.length - 1] as TaggablePart;
  if (part.providerOptions?.openrouter?.cacheControl) return false;
  parts[parts.length - 1] = {
    ...part,
    providerOptions: {
      ...part.providerOptions,
      openrouter: { ...part.providerOptions?.openrouter, cacheControl: { type: 'ephemeral' } },
    },
  };
  prompt[lastIndex] = { ...last, content: parts };
  return true;
}

export function mapUsage(usage: {
  inputTokens?: { total?: number; noCache?: number; cacheRead?: number; cacheWrite?: number };
  outputTokens?: { total?: number };
}): TokenUsage {
  const cachedInputTokens = usage.inputTokens?.cacheRead ?? 0;
  const inputTotal = usage.inputTokens?.total ?? 0;
  // Prefer the provider's explicit uncached count; else derive it from the total.
  const inputTokens = usage.inputTokens?.noCache ?? Math.max(inputTotal - cachedInputTokens, 0);
  return {
    inputTokens,
    outputTokens: usage.outputTokens?.total ?? 0,
    cachedInputTokens,
    // OpenRouter reports cache writes inside the uncached count (`noCache`).
    cacheWriteTokens: usage.inputTokens?.cacheWrite ?? 0,
  };
}

/**
 * The USD the provider billed for a call, when it says: OpenRouter returns it as
 * `providerMetadata.openrouter.usage.cost` (credits are USD). Null when absent
 * or malformed, so the caller estimates instead.
 */
export function billedCostUsd(providerMetadata: unknown): number | null {
  const cost = (providerMetadata as { openrouter?: { usage?: { cost?: unknown } } } | undefined)
    ?.openrouter?.usage?.cost;
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/** Extract text + tool calls from the v4 generate result for the trace. */
function mapOutput(result: {
  content: Array<Record<string, unknown>>;
  finishReason: { unified: string };
}): {
  text: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReason: string;
} {
  let text = '';
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  for (const part of result.content) {
    if (part.type === 'text' && typeof part.text === 'string') {
      text += part.text;
    } else if (part.type === 'tool-call') {
      toolCalls.push({
        id: String(part.toolCallId ?? ''),
        name: String(part.toolName ?? ''),
        arguments: typeof part.input === 'string' ? part.input : JSON.stringify(part.input ?? {}),
      });
    }
  }
  return { text, toolCalls, finishReason: result.finishReason.unified };
}

/**
 * A serializable view of the request for the trace: the prompt messages, the
 * offered tool names, the tool choice, and the token cap. Langfuse just JSON-
 * serializes this, so the raw provider shapes are fine.
 */
function safeInput(params: {
  prompt?: unknown;
  tools?: unknown;
  toolChoice?: unknown;
  maxOutputTokens?: number;
  temperature?: number;
}): unknown {
  const toolNames = Array.isArray(params.tools)
    ? params.tools
        .map((t) =>
          t && typeof t === 'object' && 'name' in t ? (t as { name: unknown }).name : undefined,
        )
        .filter(Boolean)
    : undefined;
  return {
    prompt: params.prompt,
    tools: toolNames,
    toolChoice: params.toolChoice,
    maxOutputTokens: params.maxOutputTokens,
    temperature: params.temperature,
  };
}

/**
 * A `LanguageModel` that makes no network call and returns an empty completion
 * at zero cost. Handed out by the factory when `OPENROUTER_API_KEY` is absent,
 * so the reviewer's `generateText` loop (and the indexer's `generateObject`)
 * terminate on the first turn (empty text, no tool calls) rather than crashing —
 * the app still boots in local dev / CI without a key.
 */
export function noopLanguageModel(modelId = 'noop'): LanguageModel {
  const zeroUsage = {
    inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 0, reasoning: 0 },
    totalTokens: 0,
  };
  return {
    specificationVersion: 'v4',
    provider: 'noop',
    modelId,
    supportedUrls: {},
    async doGenerate() {
      return {
        content: [],
        finishReason: { unified: 'stop', raw: undefined },
        usage: zeroUsage,
        warnings: [],
      };
    },
    async doStream() {
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: zeroUsage,
            });
            controller.close();
          },
        }),
      };
    },
  } as unknown as LanguageModel;
}

/** Whether the failover model marked this result as served by the backup key. */
function servedByBackup(metadata: unknown): boolean {
  const tently = (metadata as { tently?: { keyAccount?: unknown } } | undefined)?.tently;
  return tently?.keyAccount === BACKUP_SERVED_METADATA.tently.keyAccount;
}
