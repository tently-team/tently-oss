import type { ProvenanceLink } from '@repo/core';
import type { LanguageModel } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import type { GetModel } from './factory.js';
import { extractDecisions } from './mining.js';

const ZERO_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, reasoning: 0 },
  totalTokens: 0,
};

/** A `getModel` whose `generateObject` call returns `object` (as JSON text). */
function getModelReturning(object: unknown): GetModel {
  const model = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    async doGenerate() {
      return {
        content: [{ type: 'text', text: JSON.stringify(object) }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: ZERO_USAGE,
        warnings: [],
      };
    },
    async doStream() {
      throw new Error('not used');
    },
  };
  return () => model as unknown as LanguageModel;
}

/** A `getModel` whose call always throws — exercises the error path. */
function getModelThrowing(): GetModel {
  const model = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('provider exploded');
    },
    async doStream() {
      throw new Error('not used');
    },
  };
  return () => model as unknown as LanguageModel;
}

const PROV: ProvenanceLink = { kind: 'DOC', ref: 'spec.pdf', label: 'spec.pdf' };

describe('extractDecisions', () => {
  it('parses candidates, drops blank titles, clamps confidence, and tags provenance', async () => {
    const out = await extractDecisions({
      getModel: getModelReturning({
        decisions: [
          {
            title: '  Route work through JobQueue  ',
            rationale: 'never touch pg-boss',
            enforcement: 'BLOCKING',
            confidence: 1.5, // out of range → clamped to 1
          },
          { title: '   ', rationale: 'blank title is dropped', enforcement: 'ADVISORY' },
        ],
      }),
      systemPrompt: 'mine',
      source: 'some document text',
      provenance: PROV,
      authority: 'CANONICAL',
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.title).toBe('Route work through JobQueue');
    expect(out[0]!.confidence).toBe(1);
    expect(out[0]!.provenance).toEqual(PROV);
    expect(out[0]!.authority).toBe('CANONICAL');
  });

  it('drops a candidate missing the required enforcement rather than fabricating one', async () => {
    const out = await extractDecisions({
      getModel: getModelReturning({ decisions: [{ title: 'No enforcement', confidence: 0.9 }] }),
      systemPrompt: 'mine',
      source: 'text',
      provenance: PROV,
    });
    expect(out).toEqual([]);
  });

  it('returns [] for empty source without calling the model', async () => {
    const getModel = vi.fn(getModelReturning({ decisions: [] }));
    const out = await extractDecisions({
      getModel,
      systemPrompt: 'm',
      source: '   ',
      provenance: PROV,
    });
    expect(out).toEqual([]);
    expect(getModel).not.toHaveBeenCalled();
  });

  it('never throws on a provider error — reports via onError and returns []', async () => {
    const onError = vi.fn();
    const out = await extractDecisions({
      getModel: getModelThrowing(),
      systemPrompt: 'm',
      source: 'text',
      provenance: PROV,
      maxRetries: 0,
      onError,
    });
    expect(out).toEqual([]);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]![1]).toEqual(PROV);
  });

  it('defaults authority to SUPPORTING when the caller omits it', async () => {
    const out = await extractDecisions({
      getModel: getModelReturning({
        decisions: [{ title: 'A rule', rationale: '', enforcement: 'ADVISORY', confidence: 0.5 }],
      }),
      systemPrompt: 'mine',
      source: 'text',
      provenance: PROV,
    });
    expect(out[0]!.authority).toBe('SUPPORTING');
  });
});
