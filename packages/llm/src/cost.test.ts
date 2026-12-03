import type { CallAttribution } from '@repo/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Fakes the `langfuse` SDK's client surface: `.trace(...)` returns an object
 * whose `.generation(...)` records what it was called with, so tests can
 * assert on trace/generation shape without a real network call.
 */
const traceCalls: unknown[] = [];
const generationCalls: unknown[] = [];
const flushAsync = vi.fn(async () => {});

vi.mock('langfuse', () => {
  class FakeLangfuse {
    trace(args: unknown) {
      traceCalls.push(args);
      return {
        generation: (genArgs: unknown) => {
          generationCalls.push(genArgs);
        },
      };
    }
    async flushAsync() {
      await flushAsync();
    }
  }
  return { Langfuse: FakeLangfuse };
});

const { LangfuseCostSink } = await import('./cost.js');
import type { LlmTraceEvent } from './cost.js';

function baseEvent(attribution: CallAttribution): LlmTraceEvent {
  return {
    model: 'anthropic/claude-x',
    tier: 'judge',
    attribution,
    inputTokens: 100,
    outputTokens: 50,
    cachedInputTokens: 0,
    costUsd: 0.01,
    latencyMs: 500,
    startedAt: new Date('2026-07-18T00:00:00.000Z'),
  };
}

describe('LangfuseCostSink', () => {
  beforeEach(() => {
    traceCalls.length = 0;
    generationCalls.length = 0;
    flushAsync.mockClear();
  });

  it('groups every call of one review under a single stable, PR-centric trace', () => {
    const sink = new LangfuseCostSink({ publicKey: 'pk', secretKey: 'sk' });
    const reviewTraceId = 'review-trace-1';
    const attribution: CallAttribution = {
      orgId: 'org-1',
      repoId: 'repo-1',
      repoName: 'acme/widgets',
      pr: '42',
      operation: 'review',
      agent: 'reviewer',
      traceId: reviewTraceId,
      stage: 'plan',
    };

    sink.record(baseEvent(attribution));
    sink.record(baseEvent({ ...attribution, stage: 'investigate:h1' }));
    sink.record(baseEvent({ ...attribution, stage: 'synthesize' }));

    expect(traceCalls).toHaveLength(3);
    // Every call carries the same trace id, so Langfuse groups them into one trace.
    for (const call of traceCalls) {
      expect(call).toMatchObject({ id: reviewTraceId, name: 'review acme/widgets #42' });
    }
    // The trace name is stable (identical) across all events of the review.
    const names = new Set(traceCalls.map((c) => (c as { name: string }).name));
    expect(names.size).toBe(1);
  });

  it('names each generation by stage, not by the shared "review" operation', () => {
    const sink = new LangfuseCostSink({ publicKey: 'pk', secretKey: 'sk' });
    const attribution: CallAttribution = {
      orgId: 'org-1',
      repoId: 'repo-1',
      pr: '42',
      operation: 'review',
      agent: 'reviewer',
      traceId: 'trace-1',
    };

    sink.record(baseEvent({ ...attribution, stage: 'plan' }));
    sink.record(baseEvent({ ...attribution, stage: 'investigate:h1' }));
    sink.record(baseEvent({ ...attribution, stage: 'synthesize' }));
    sink.record(baseEvent({ ...attribution, stage: 'verify' }));

    const names = generationCalls.map((c) => (c as { name: string }).name);
    expect(names).toEqual(['plan', 'investigate:h1', 'synthesize', 'verify']);
  });

  it('falls back to repoId, then to the operation/agent naming, when repoName/stage are absent', () => {
    const sink = new LangfuseCostSink({ publicKey: 'pk', secretKey: 'sk' });

    sink.record(baseEvent({ orgId: 'org-1', repoId: 'repo-1', pr: '7', operation: 'review' }));
    sink.record(baseEvent({ agent: 'reviewer' }));
    sink.record(baseEvent({ operation: 'mine-embed' }));

    const names = traceCalls.map((c) => (c as { name: string }).name);
    expect(names[0]).toBe('review repo-1 #7');
    expect(names[1]).toBe('reviewer-agent');
    expect(names[2]).toBe('mine-embed');

    const genNames = generationCalls.map((c) => (c as { name: string }).name);
    expect(genNames[0]).toBe('review');
    expect(genNames[1]).toBe('reviewer.completion');
    expect(genNames[2]).toBe('mine-embed');
  });

  it('does not set a trace id when attribution has none (each call is its own trace)', () => {
    const sink = new LangfuseCostSink({ publicKey: 'pk', secretKey: 'sk' });
    sink.record(baseEvent({ operation: 'mine-embed' }));
    expect(traceCalls[0]).not.toHaveProperty('id');
  });

  it('carries repoName into trace metadata alongside the ids', () => {
    const sink = new LangfuseCostSink({ publicKey: 'pk', secretKey: 'sk' });
    sink.record(
      baseEvent({
        orgId: 'org-1',
        repoId: 'repo-1',
        repoName: 'acme/widgets',
        pr: '42',
        operation: 'review',
        stage: 'plan',
      }),
    );
    expect(traceCalls[0]).toMatchObject({
      metadata: expect.objectContaining({ repoName: 'acme/widgets', stage: 'plan' }),
    });
  });

  it('flushes through to the underlying client', async () => {
    const sink = new LangfuseCostSink({ publicKey: 'pk', secretKey: 'sk' });
    await sink.flush();
    expect(flushAsync).toHaveBeenCalledOnce();
  });
});
