import type { CallAttribution } from '@repo/core';
import { Langfuse } from 'langfuse';

/**
 * A record of one LLM call, tagged for per-PR cost attribution. This is the
 * shape every observability sink receives; Langfuse is one implementation, and
 * the in-memory sink is what tests assert against.
 */
/** Whose API key a call billed to: the platform's, or the org's own (BYOK). */
export type KeySource = 'platform' | 'org';

export interface LlmTraceEvent {
  model: string;
  tier: string;
  attribution: CallAttribution;
  /**
   * Whose key paid for the call. `org` calls are billed by the provider to the
   * customer, so they're tagged (`key:org`) to be excluded from platform spend.
   * Absent on events recorded before BYOK existed — read as `platform`.
   */
  keySource?: KeySource;
  /**
   * `backup` when our key had failed and the backup OpenRouter key
   * (`OPENROUTER_API_KEY_FALLBACK`) served the call — still `keySource:
   * 'platform'`, but billed to the backup account. Tagged `key-account:backup`
   * so what that account paid, and whether it's carrying routine traffic, is
   * visible. Absent = our own key.
   */
  keyAccount?: 'backup';
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Subset of `inputTokens` written to the prompt cache, when reported. */
  cacheWriteTokens?: number;
  costUsd: number;
  /**
   * Where `costUsd` came from: `provider` = what the provider billed (OpenRouter's
   * `usage.cost`), `estimate` = list price from `@repo/core`'s price table, `free`
   * = nothing is billed (local embeddings). Absent reads as `estimate`.
   */
  costSource?: 'provider' | 'estimate' | 'free';
  latencyMs: number;
  startedAt: Date;
  /**
   * The request (prompt, tool names, tool choice, token cap) so prompts, tool
   * schemas, and prior tool results are inspectable in Langfuse. Free-form — the
   * exact shape is the model layer's concern; the sink just serializes it.
   */
  input?: unknown;
  /** The model result (text, requested tool calls, finish reason). Free-form. */
  output?: unknown;
}

/** Where trace events go. Multiple sinks can be layered. */
export interface CostSink {
  record(event: LlmTraceEvent): void;
  /** Flush any buffered events to the backend. Safe to call repeatedly. */
  flush(): Promise<void>;
}

/**
 * Collects events in memory. Used by tests, scripts and the bench. Each event
 * carries the full prompt and response, so a long-lived process (the worker)
 * must bound it with `maxEvents` — 0 keeps nothing — or it grows without limit.
 */
export class InMemoryCostSink implements CostSink {
  readonly events: LlmTraceEvent[] = [];
  private readonly maxEvents: number;

  constructor(opts: { maxEvents?: number } = {}) {
    this.maxEvents = opts.maxEvents ?? Number.POSITIVE_INFINITY;
  }

  record(event: LlmTraceEvent): void {
    if (this.maxEvents <= 0) return;
    this.events.push(event);
    if (this.events.length > this.maxEvents) this.events.shift();
  }
  async flush(): Promise<void> {
    // Nothing buffered elsewhere.
  }
  totalCostUsd(): number {
    return this.events.reduce((sum, e) => sum + e.costUsd, 0);
  }
}

/** Model spend summed over every call that carried one trace id. Numbers only. */
export interface TraceUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  /** The part of `costUsd` billed to the workspace's own key (BYOK). */
  orgCostUsd: number;
  /** Whose keys paid, across the calls. */
  keySources: KeySource[];
}

interface TraceEntry extends TraceUsage {
  touchedAt: number;
}

/**
 * Per-trace spend accumulator: what the worker reads to record each review's
 * usage. Unlike {@link InMemoryCostSink} it keeps only counters (never prompts),
 * keyed by `attribution.traceId` — so a review's total is exact even when other
 * calls on the same PR (a `@tently` mention) run concurrently. The owner `take`s
 * a trace when its work ends; traces nobody takes (calls without a reader, e.g.
 * mining) are evicted after `ttlMs` idle, so memory stays bounded.
 */
export class TraceUsageSink implements CostSink {
  private readonly traces = new Map<string, TraceEntry>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? 2 * 60 * 60 * 1000;
    this.now = opts.now ?? Date.now;
  }

  record(event: LlmTraceEvent): void {
    const traceId = event.attribution.traceId;
    if (!traceId) return;
    const now = this.now();
    let entry = this.traces.get(traceId);
    if (!entry) {
      this.evictIdle(now);
      entry = {
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        costUsd: 0,
        orgCostUsd: 0,
        keySources: [],
        touchedAt: now,
      };
      this.traces.set(traceId, entry);
    }
    entry.calls += 1;
    entry.inputTokens += event.inputTokens;
    entry.outputTokens += event.outputTokens;
    entry.cachedInputTokens += event.cachedInputTokens;
    entry.costUsd += event.costUsd;
    const source = event.keySource ?? 'platform';
    if (source === 'org') entry.orgCostUsd += event.costUsd;
    if (!entry.keySources.includes(source)) entry.keySources.push(source);
    entry.touchedAt = now;
  }

  /** The trace's totals so far, or null if it made no calls. */
  peek(traceId: string): TraceUsage | null {
    const entry = this.traces.get(traceId);
    return entry ? toUsage(entry) : null;
  }

  /** The trace's totals, forgetting it. Null if it made no calls. */
  take(traceId: string): TraceUsage | null {
    const entry = this.traces.get(traceId);
    if (!entry) return null;
    this.traces.delete(traceId);
    return toUsage(entry);
  }

  /** Traces currently held (tests / diagnostics). */
  get size(): number {
    return this.traces.size;
  }

  async flush(): Promise<void> {
    // Nothing buffered elsewhere.
  }

  private evictIdle(now: number): void {
    for (const [id, entry] of this.traces) {
      if (now - entry.touchedAt > this.ttlMs) this.traces.delete(id);
    }
  }
}

function toUsage(entry: TraceEntry): TraceUsage {
  const { touchedAt: _, ...usage } = entry;
  return { ...usage, keySources: [...usage.keySources] };
}

/**
 * Sends each call to Langfuse as a generation span, tagged with org/repo/PR and
 * cost. Constructed only when Langfuse keys are present; otherwise the router
 * uses the in-memory sink and stays a no-op on the network.
 */
export class LangfuseCostSink implements CostSink {
  private readonly client: Langfuse;

  constructor(opts: { publicKey: string; secretKey: string; baseUrl?: string }) {
    this.client = new Langfuse({
      publicKey: opts.publicKey,
      secretKey: opts.secretKey,
      baseUrl: opts.baseUrl,
    });
  }

  record(event: LlmTraceEvent): void {
    const trace = this.client.trace({
      ...(event.attribution.traceId ? { id: event.attribution.traceId } : {}),
      name: traceName(event.attribution),
      userId: event.attribution.orgId,
      metadata: traceMetadata(event.attribution, {
        tier: event.tier,
        keySource: event.keySource ?? 'platform',
        ...(event.keyAccount ? { keyAccount: event.keyAccount } : {}),
      }),
      tags: [
        ...traceTags(event.attribution),
        `tier:${event.tier}`,
        `key:${event.keySource ?? 'platform'}`,
        ...(event.keyAccount ? [`key-account:${event.keyAccount}`] : []),
      ],
    });
    trace.generation({
      // Prefer the review-stage label (`plan`, `investigate:h1`, `synthesize`,
      // `verify`) so generations within one grouped trace read as the stage
      // that produced them, not all as the same operation name.
      name:
        event.attribution.stage ??
        event.attribution.operation ??
        `${event.attribution.agent ?? 'llm'}.completion`,
      model: event.model,
      startTime: event.startedAt,
      endTime: new Date(event.startedAt.getTime() + event.latencyMs),
      input: event.input,
      output: event.output,
      usage: {
        input: event.inputTokens,
        output: event.outputTokens,
        total: event.inputTokens + event.outputTokens,
      },
      usageDetails: {
        input: event.inputTokens,
        output: event.outputTokens,
        cached: event.cachedInputTokens,
        total: event.inputTokens + event.outputTokens + event.cachedInputTokens,
      },
      costDetails: { total: event.costUsd },
      metadata: {
        cachedInputTokens: event.cachedInputTokens,
        costUsd: event.costUsd,
      },
    });
  }

  async flush(): Promise<void> {
    await this.client.flushAsync();
  }
}

/**
 * The Langfuse trace name. A single review shares one trace (the worker sets
 * `attribution.traceId` once per review, before any stage runs), so this name
 * needs to be stable and PR-centric across all of a review's calls — not
 * per-call — or the trace reads as generic "review" noise instead of the PR it
 * covers. Everything else (mining, non-review agent calls) keeps the previous
 * agent-based / operation fallback naming.
 */
function traceName(attribution: CallAttribution): string {
  if (attribution.operation === 'review' && attribution.pr) {
    const repo = attribution.repoName ?? attribution.repoId;
    return `review${repo ? ` ${repo}` : ''} #${attribution.pr}`.trim();
  }
  return attribution.agent ? `${attribution.agent}-agent` : (attribution.operation ?? 'llm-call');
}

function traceTags(attribution: CallAttribution): string[] {
  return [
    ...(attribution.agent ? [`agent:${attribution.agent}`, attribution.agent] : []),
    ...(attribution.orgId ? [`org:${attribution.orgId}`] : []),
    ...(attribution.repoId ? [`repo:${attribution.repoId}`] : []),
    ...(attribution.pr ? [`pr:${attribution.pr}`] : []),
    // Free-form label (e.g. which reviewer produced the run) as a bare,
    // filterable tag in the Langfuse dashboard.
    ...(attribution.label ? [attribution.label] : []),
  ];
}

function traceMetadata(
  attribution: CallAttribution,
  metadata: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    orgId: attribution.orgId,
    repoId: attribution.repoId,
    repoName: attribution.repoName,
    pr: attribution.pr,
    agent: attribution.agent,
    operation: attribution.operation,
    stage: attribution.stage,
    label: attribution.label,
    ...metadata,
  };
}

/** Build the right sink from env: Langfuse when keyed, in-memory otherwise. */
export function buildCostSink(env: NodeJS.ProcessEnv = process.env): CostSink {
  const publicKey = env.LANGFUSE_PUBLIC_KEY;
  const secretKey = env.LANGFUSE_SECRET_KEY;
  if (publicKey && secretKey) {
    return new LangfuseCostSink({
      publicKey,
      secretKey,
      baseUrl: env.LANGFUSE_BASE_URL,
    });
  }
  return new InMemoryCostSink();
}

/** Combine several sinks (e.g. always keep an in-memory one for tests + metrics). */
export class MultiCostSink implements CostSink {
  constructor(private readonly sinks: CostSink[]) {}
  record(event: LlmTraceEvent): void {
    for (const sink of this.sinks) sink.record(event);
  }
  async flush(): Promise<void> {
    await Promise.all(this.sinks.map((s) => s.flush()));
  }
}
