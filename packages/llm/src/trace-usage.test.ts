import type { CallAttribution } from '@repo/core';
import { describe, expect, it } from 'vitest';
import { InMemoryCostSink, type LlmTraceEvent, TraceUsageSink } from './cost.js';

function event(attribution: CallAttribution, over: Partial<LlmTraceEvent> = {}): LlmTraceEvent {
  return {
    model: 'anthropic/claude-sonnet-5.5',
    tier: 'judge',
    attribution,
    inputTokens: 100,
    outputTokens: 10,
    cachedInputTokens: 50,
    costUsd: 0.01,
    latencyMs: 5,
    startedAt: new Date(),
    input: 'a very long prompt',
    ...over,
  };
}

describe('TraceUsageSink', () => {
  it('sums a trace across calls and forgets it when taken', () => {
    const sink = new TraceUsageSink();
    sink.record(event({ traceId: 'r1' }));
    sink.record(event({ traceId: 'r1' }, { costUsd: 0.02, keySource: 'org' }));
    expect(sink.take('r1')).toEqual({
      calls: 2,
      inputTokens: 200,
      outputTokens: 20,
      cachedInputTokens: 100,
      costUsd: 0.03,
      orgCostUsd: 0.02,
      keySources: ['platform', 'org'],
    });
    expect(sink.take('r1')).toBeNull();
    expect(sink.size).toBe(0);
  });

  it("keeps concurrent calls on the same PR out of a review's total", () => {
    const sink = new TraceUsageSink();
    const pr = { repoId: 'repo', pr: '7' };
    sink.record(event({ ...pr, traceId: 'review' }));
    sink.record(event({ ...pr, traceId: 'mention' }, { costUsd: 0.5 }));
    sink.record(event({ ...pr })); // no trace id: not accumulated at all
    expect(sink.take('review')?.costUsd).toBeCloseTo(0.01, 9);
  });

  it('evicts traces nobody takes once they go idle', () => {
    let now = 0;
    const sink = new TraceUsageSink({ ttlMs: 1_000, now: () => now });
    sink.record(event({ traceId: 'orphan' }));
    now = 5_000;
    sink.record(event({ traceId: 'fresh' }));
    expect(sink.size).toBe(1);
    expect(sink.peek('orphan')).toBeNull();
  });
});

describe('InMemoryCostSink', () => {
  it('bounds retained events when asked', () => {
    const none = new InMemoryCostSink({ maxEvents: 0 });
    none.record(event({}));
    expect(none.events).toHaveLength(0);

    const two = new InMemoryCostSink({ maxEvents: 2 });
    for (const cost of [1, 2, 3]) two.record(event({}, { costUsd: cost }));
    expect(two.events.map((e) => e.costUsd)).toEqual([2, 3]);
  });
});
