import type { GetModel } from '@repo/llm';
import type { LanguageModel } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import type { MinedDecision } from './indexer.js';
import { JUDGE_BATCH_SIZE, judgeDecisions } from './judge.js';

const ZERO_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, reasoning: 0 },
  totalTokens: 0,
};

/** A model whose Nth call returns `responses[N]`; a `null` entry throws. */
function scriptedModel(responses: (unknown | null)[]): {
  getModel: GetModel;
  calls: () => number;
} {
  let n = 0;
  const model = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    async doGenerate() {
      const body = responses[Math.min(n, responses.length - 1)];
      n += 1;
      if (body === null) throw new Error('simulated provider failure');
      return {
        content: [{ type: 'text', text: JSON.stringify(body) }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: ZERO_USAGE,
        warnings: [],
      };
    },
    async doStream() {
      throw new Error('not used');
    },
  };
  return { getModel: () => model as unknown as LanguageModel, calls: () => n };
}

const candidate = (title: string): MinedDecision => ({
  title,
  rationale: '',
  kind: 'PATTERN',
  enforcement: 'ADVISORY',
  includePaths: [],
  sourceQuote: '',
  confidence: 0.9,
  provenance: { kind: 'DOC', ref: 'docs/x.md', label: 'docs/x.md' },
  authority: 'SUPPORTING',
});

const keepAll = (n: number) => ({
  verdicts: Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    verdict: 'KEEP',
    enforcement: 'ADVISORY',
    reason: 'ok',
  })),
});

describe('judgeDecisions batching', () => {
  it('splits a large candidate set into bounded batches', async () => {
    // The bug this exists for: one call over every candidate outgrew the output
    // cap on a real repo, truncated, failed schema validation, and silently
    // skipped the whole precision pass.
    const total = JUDGE_BATCH_SIZE * 3 + 4;
    const { getModel, calls } = scriptedModel([keepAll(JUDGE_BATCH_SIZE)]);
    const out = await judgeDecisions({
      getModel,
      systemPrompt: 'judge',
      candidates: Array.from({ length: total }, (_, i) => candidate(`rule ${i}`)),
    });
    expect(calls()).toBe(Math.ceil(total / JUDGE_BATCH_SIZE));
    expect(out).toHaveLength(total);
  });

  it('numbers ids per batch, so a verdict maps to the right candidate', async () => {
    // Every batch is told ids 1..n, so batch 2's "id 1" is its own first item.
    const { getModel } = scriptedModel([
      { verdicts: [{ id: 1, verdict: 'REJECT', enforcement: 'ADVISORY', reason: 'x' }] },
    ]);
    const candidates = Array.from({ length: JUDGE_BATCH_SIZE + 1 }, (_, i) =>
      candidate(`rule ${i}`),
    );
    const out = await judgeDecisions({ getModel, systemPrompt: 'judge', candidates });
    // First item of each of the two batches is rejected — indices 0 and 25.
    expect(out.map((d) => d.title)).not.toContain('rule 0');
    expect(out.map((d) => d.title)).not.toContain(`rule ${JUDGE_BATCH_SIZE}`);
    expect(out).toHaveLength(JUDGE_BATCH_SIZE - 1);
  });

  it('isolates a failed batch instead of losing the whole pass', async () => {
    // Batch 1 fails, batch 2 succeeds and rejects its first item.
    const { getModel } = scriptedModel([
      null,
      { verdicts: [{ id: 1, verdict: 'REJECT', enforcement: 'ADVISORY', reason: 'x' }] },
    ]);
    const candidates = Array.from({ length: JUDGE_BATCH_SIZE + 2 }, (_, i) =>
      candidate(`rule ${i}`),
    );
    const out = await judgeDecisions({ getModel, systemPrompt: 'judge', candidates });
    // The failed batch is kept whole; the healthy one still filters.
    expect(out).toHaveLength(JUDGE_BATCH_SIZE + 1);
    expect(out.map((d) => d.title)).toContain('rule 0');
    expect(out.map((d) => d.title)).not.toContain(`rule ${JUDGE_BATCH_SIZE}`);
  });

  it('keeps a candidate the judge returned no verdict for', async () => {
    // Silence is not a rejection — a truncated response must not empty the store.
    const { getModel } = scriptedModel([{ verdicts: [] }]);
    const out = await judgeDecisions({
      getModel,
      systemPrompt: 'judge',
      candidates: [candidate('a'), candidate('b')],
    });
    expect(out).toHaveLength(2);
  });

  it('applies the judge’s enforcement correction', async () => {
    const { getModel } = scriptedModel([
      { verdicts: [{ id: 1, verdict: 'KEEP', enforcement: 'BLOCKING', reason: 'breaks things' }] },
    ]);
    const out = await judgeDecisions({
      getModel,
      systemPrompt: 'judge',
      candidates: [candidate('a')],
    });
    expect(out[0]!.enforcement).toBe('BLOCKING');
  });

  it('makes no call for an empty candidate list', async () => {
    const { getModel, calls } = scriptedModel([keepAll(1)]);
    expect(await judgeDecisions({ getModel, systemPrompt: 'j', candidates: [] })).toEqual([]);
    expect(calls()).toBe(0);
  });
});
