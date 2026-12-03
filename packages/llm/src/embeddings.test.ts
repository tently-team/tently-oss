import type OpenAI from 'openai';
import { describe, expect, it, vi } from 'vitest';
import { loadLlmConfig } from './config.js';
import { InMemoryCostSink } from './cost.js';
import {
  BGE_QUERY_INSTRUCTION,
  LocalEmbedder,
  NoopEmbedder,
  OpenRouterEmbedder,
  type PipelineLoader,
} from './embeddings.js';

type EmbeddingResponse = Awaited<ReturnType<OpenAI['embeddings']['create']>>;
type EmbeddingParams = OpenAI.Embeddings.EmbeddingCreateParams;

/**
 * Builds a fake OpenAI client whose embeddings.create returns a fixed response,
 * capturing the params so batching/dimension requests can be asserted. Only the
 * surface the embedder touches is implemented — no network.
 */
function fakeOpenAI(response: EmbeddingResponse): {
  client: OpenAI;
  lastParams: () => EmbeddingParams;
} {
  let params: EmbeddingParams | undefined;
  const client = {
    embeddings: {
      create: async (p: EmbeddingParams) => {
        params = p;
        return response;
      },
    },
  } as unknown as OpenAI;
  return {
    client,
    lastParams: () => {
      if (!params) throw new Error('create was not called');
      return params;
    },
  };
}

/** A canned embedding data item of a given length, filled with `value`. */
function vec(index: number, length: number, value: number): { index: number; embedding: number[] } {
  return { index, embedding: new Array<number>(length).fill(value) };
}

function response(
  data: Array<{ index: number; embedding: number[] }>,
  usage?: { prompt_tokens: number; total_tokens: number },
): EmbeddingResponse {
  return {
    object: 'list',
    model: 'openai/text-embedding-3-small',
    data: data.map((d) => ({
      object: 'embedding' as const,
      index: d.index,
      embedding: d.embedding,
    })),
    usage: usage ?? { prompt_tokens: 0, total_tokens: 0 },
  } as unknown as EmbeddingResponse;
}

// Small dimension keeps fixtures readable; the real default is 1536.
const testConfig = loadLlmConfig({
  OPENROUTER_API_KEY: 'test-key',
  LLM_MODEL_EMBEDDING: 'openai/text-embedding-3-small',
  LLM_EMBEDDING_DIM: '4',
  LLM_EMBEDDING_PRICE_PER_MILLION: '0.02',
});

describe('OpenRouterEmbedder', () => {
  it('batches all texts into one call, returns one vector per input in order', async () => {
    const sink = new InMemoryCostSink();
    // Return data out of order to prove we sort by `index`.
    const { client, lastParams } = fakeOpenAI(
      response([vec(1, 4, 0.2), vec(0, 4, 0.1), vec(2, 4, 0.3)], {
        prompt_tokens: 1_000_000,
        total_tokens: 1_000_000,
      }),
    );

    const embedder = new OpenRouterEmbedder({ config: testConfig, sink, client });
    const result = await embedder.embed({
      texts: ['a', 'b', 'c'],
      attribution: { orgId: 'org-1', repoId: 'repo-1', operation: 'mine-embed' },
    });

    // One provider call carrying all three inputs and the requested dimension.
    const params = lastParams();
    expect(params.input).toEqual(['a', 'b', 'c']);
    expect(params.dimensions).toBe(4);
    expect(params.model).toBe('openai/text-embedding-3-small');
    // Must request float encoding: the SDK defaults to base64, which some
    // providers (Gemini embeddings) reject, breaking the response shape.
    expect(params.encoding_format).toBe('float');

    // Ordered by index, not by response order.
    expect(result.embeddings).toEqual([
      [0.1, 0.1, 0.1, 0.1],
      [0.2, 0.2, 0.2, 0.2],
      [0.3, 0.3, 0.3, 0.3],
    ]);
    expect(result.model).toBe('openai/text-embedding-3-small');
    expect(result.inputTokens).toBe(1_000_000);
    // 1M tokens @ $0.02 / 1M = $0.02.
    expect(result.costUsd).toBeCloseTo(0.02, 9);
  });

  it('records an attributed trace event to the sink', async () => {
    const sink = new InMemoryCostSink();
    const { client } = fakeOpenAI(
      response([vec(0, 4, 0.5)], { prompt_tokens: 500_000, total_tokens: 500_000 }),
    );

    const embedder = new OpenRouterEmbedder({ config: testConfig, sink, client });
    await embedder.embed({
      texts: ['hello'],
      attribution: { orgId: 'org-1', repoId: 'repo-1', pr: '7', operation: 'review-embed' },
    });

    expect(sink.events).toHaveLength(1);
    const event = sink.events[0]!;
    expect(event.tier).toBe('embedding');
    expect(event.model).toBe('openai/text-embedding-3-small');
    expect(event.attribution).toEqual({
      orgId: 'org-1',
      repoId: 'repo-1',
      pr: '7',
      operation: 'review-embed',
    });
    expect(event.inputTokens).toBe(500_000);
    expect(event.outputTokens).toBe(0);
    expect(event.costUsd).toBeCloseTo(0.01, 9);
    expect(sink.totalCostUsd()).toBeCloseTo(0.01, 9);
  });

  it('throws when a returned vector length differs from the configured dimension', async () => {
    const sink = new InMemoryCostSink();
    // dimension is 4 but the provider returned a length-3 vector.
    const { client } = fakeOpenAI(response([vec(0, 3, 0.1)]));

    const embedder = new OpenRouterEmbedder({ config: testConfig, sink, client });
    await expect(embedder.embed({ texts: ['x'] })).rejects.toThrow(/length 3, expected 4/);
  });

  it('throws when the provider returns a different number of vectors than inputs', async () => {
    const sink = new InMemoryCostSink();
    const { client } = fakeOpenAI(response([vec(0, 4, 0.1)]));

    const embedder = new OpenRouterEmbedder({ config: testConfig, sink, client });
    await expect(embedder.embed({ texts: ['x', 'y'] })).rejects.toThrow(/1 vectors for 2 inputs/);
  });

  it('estimates tokens (~4 chars/token) when usage omits token counts', async () => {
    const sink = new InMemoryCostSink();
    // usage reports zero tokens → fall back to a char-based estimate.
    const { client } = fakeOpenAI(
      response([vec(0, 4, 0.1)], { prompt_tokens: 0, total_tokens: 0 }),
    );

    const embedder = new OpenRouterEmbedder({ config: testConfig, sink, client });
    const result = await embedder.embed({ texts: ['12345678'] }); // 8 chars → 2 tokens
    expect(result.inputTokens).toBe(2);
    expect(result.costUsd).toBeCloseTo((2 / 1_000_000) * 0.02, 12);
  });

  it('short-circuits an empty batch without calling the provider', async () => {
    const sink = new InMemoryCostSink();
    let called = false;
    const client = {
      embeddings: {
        create: async () => {
          called = true;
          return response([]);
        },
      },
    } as unknown as OpenAI;

    const embedder = new OpenRouterEmbedder({ config: testConfig, sink, client });
    const result = await embedder.embed({ texts: [] });
    expect(called).toBe(false);
    expect(result.embeddings).toEqual([]);
    expect(result.costUsd).toBe(0);
    expect(sink.events).toHaveLength(0);
  });

  it('exposes the configured dimension', () => {
    const embedder = new OpenRouterEmbedder({
      config: testConfig,
      sink: new InMemoryCostSink(),
      client: fakeOpenAI(response([])).client,
    });
    expect(embedder.dimension).toBe(4);
  });
});

describe('NoopEmbedder', () => {
  it('returns zero-vectors of the configured dimension at zero cost', async () => {
    const embedder = new NoopEmbedder({ dimension: 1536 });
    const result = await embedder.embed({ texts: ['a', 'b'] });

    expect(embedder.dimension).toBe(1536);
    expect(result.embeddings).toHaveLength(2);
    for (const v of result.embeddings) {
      expect(v).toHaveLength(1536);
      expect(v.every((x) => x === 0)).toBe(true);
    }
    expect(result.costUsd).toBe(0);
    expect(result.inputTokens).toBe(0);
    expect(result.model).toBe('noop:embedding');
  });

  it('defaults to dimension 1536 (matching the decisions vector column)', async () => {
    const embedder = new NoopEmbedder();
    expect(embedder.dimension).toBe(1536);
    const result = await embedder.embed({ texts: ['x'] });
    expect(result.embeddings[0]).toHaveLength(1536);
  });
});

/**
 * Build a fake Transformers.js pipeline that returns fixed native vectors, so
 * these tests never download or run a real model.
 */
function fakeLoader(nativeVectors: number[][]): { loader: PipelineLoader; calls: () => number } {
  let calls = 0;
  const loader: PipelineLoader = async () => {
    return (texts: string[]) => {
      calls++;
      // Return one native vector per input (cycling the fixtures if needed).
      const list = texts.map((_, i) => nativeVectors[i % nativeVectors.length] as number[]);
      return Promise.resolve({ tolist: () => list });
    };
  };
  return { loader, calls: () => calls };
}

describe('LocalEmbedder', () => {
  it('zero-pads native vectors up to the target dimension', async () => {
    const { loader } = fakeLoader([[0.5, 0.5]]);
    const embedder = new LocalEmbedder({ model: 'fake', dimension: 4, loader });

    const { embeddings, model, costUsd } = await embedder.embed({ texts: ['hello'] });

    expect(embedder.dimension).toBe(4);
    expect(embeddings).toEqual([[0.5, 0.5, 0, 0]]);
    expect(model).toBe('fake');
    expect(costUsd).toBe(0); // local inference is free
  });

  it('preserves cosine similarity after zero-padding', async () => {
    // Two native vectors; padding must not change their cosine.
    const a = [0.6, 0.8];
    const b = [0.8, 0.6];
    const cos = (u: number[], v: number[]) => u.reduce((s, x, i) => s + x * (v[i] as number), 0);
    const nativeCos = cos(a, b);

    const { loader } = fakeLoader([a, b]);
    const embedder = new LocalEmbedder({ model: 'fake', dimension: 8, loader });
    const { embeddings } = await embedder.embed({ texts: ['x', 'y'] });

    expect(cos(embeddings[0] as number[], embeddings[1] as number[])).toBeCloseTo(nativeCos, 12);
  });

  it('passes native vectors through unchanged when they already match the dimension', async () => {
    const { loader } = fakeLoader([[0.1, 0.2, 0.3]]);
    const embedder = new LocalEmbedder({ model: 'fake', dimension: 3, loader });
    const { embeddings } = await embedder.embed({ texts: ['t'] });
    expect(embeddings).toEqual([[0.1, 0.2, 0.3]]);
  });

  it('throws when a native vector exceeds the target dimension', async () => {
    const { loader } = fakeLoader([[1, 2, 3, 4]]);
    const embedder = new LocalEmbedder({ model: 'fake', dimension: 2, loader });
    await expect(embedder.embed({ texts: ['t'] })).rejects.toThrow(/exceeds target 2/);
  });

  it('is a no-op on an empty batch (no model load, no cost)', async () => {
    const { loader, calls } = fakeLoader([[1]]);
    const embedder = new LocalEmbedder({ model: 'fake', dimension: 4, loader });
    const result = await embedder.embed({ texts: [] });
    expect(result.embeddings).toEqual([]);
    expect(result.costUsd).toBe(0);
    expect(calls()).toBe(0);
  });

  it('loads the pipeline once across multiple embed calls', async () => {
    let loads = 0;
    const loader: PipelineLoader = async () => {
      loads++;
      return (texts: string[]) => Promise.resolve({ tolist: () => texts.map(() => [1, 0]) });
    };
    const embedder = new LocalEmbedder({ model: 'fake', dimension: 2, loader });
    await embedder.embed({ texts: ['a'] });
    await embedder.embed({ texts: ['b'] });
    expect(loads).toBe(1);
  });

  it('prefixes query-kind texts with the BGE query instruction on BGE models', async () => {
    const seen: string[][] = [];
    const loader: PipelineLoader = async () => {
      return (texts: string[]) => {
        seen.push(texts);
        return Promise.resolve({ tolist: () => texts.map(() => [1, 0]) });
      };
    };
    const embedder = new LocalEmbedder({ model: 'Xenova/bge-small-en-v1.5', dimension: 2, loader });

    await embedder.embed({ texts: ['find the rate limit rule'], kind: 'query' });
    await embedder.embed({ texts: ['a stored decision body'] }); // document (default)

    expect(seen[0]).toEqual([`${BGE_QUERY_INSTRUCTION}find the rate limit rule`]);
    expect(seen[1]).toEqual(['a stored decision body']);
  });

  it('leaves query texts raw on non-BGE models', async () => {
    const seen: string[][] = [];
    const loader: PipelineLoader = async () => {
      return (texts: string[]) => {
        seen.push(texts);
        return Promise.resolve({ tolist: () => texts.map(() => [1, 0]) });
      };
    };
    const embedder = new LocalEmbedder({ model: 'Xenova/all-MiniLM-L6-v2', dimension: 2, loader });
    await embedder.embed({ texts: ['some query'], kind: 'query' });
    expect(seen[0]).toEqual(['some query']);
  });

  it('records a zero-cost trace to the sink', async () => {
    const record = vi.fn();
    const { loader } = fakeLoader([[0.5, 0.5]]);
    const embedder = new LocalEmbedder({
      model: 'fake',
      dimension: 4,
      loader,
      sink: { record },
    });
    await embedder.embed({ texts: ['hello'], attribution: { orgId: 'org-1' } });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ tier: 'embedding', costUsd: 0, attribution: { orgId: 'org-1' } }),
    );
  });
});
