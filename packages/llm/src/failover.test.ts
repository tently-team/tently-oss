import { classifyFailure } from '@repo/core';
import { APICallError, generateText } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildLlmRouter } from './factory.js';
import {
  KEY_FAILURE_COOLDOWN_MS,
  PrimaryKeyBreaker,
  checkFallbackKey,
  failoverLanguageModel,
  failoverReason,
} from './failover.js';
import type { LanguageModelV4 } from './org-key.js';

function providerError(statusCode: number, message = 'provider said no'): APICallError {
  return new APICallError({
    message,
    url: 'https://openrouter.ai/api/v1/chat/completions',
    requestBodyValues: {},
    statusCode,
    isRetryable: statusCode === 429 || statusCode >= 500,
  });
}

const ok = () => ({
  content: [{ type: 'text', text: 'ok' }],
  finishReason: { unified: 'stop', raw: undefined },
  usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0 }, outputTokens: { total: 1 } },
  warnings: [],
});

/** A model whose `doGenerate`/`doStream` run `impl`. */
function model(impl: () => Promise<unknown>) {
  const doGenerate = vi.fn(impl);
  const doStream = vi.fn(impl);
  return {
    model: {
      specificationVersion: 'v4',
      provider: 'openrouter',
      modelId: 'anthropic/claude-sonnet-5.5',
      supportedUrls: {},
      doGenerate,
      doStream,
    } as unknown as LanguageModelV4,
    doGenerate,
    doStream,
  };
}

const failing = (status: number, message?: string) =>
  model(async () => {
    throw providerError(status, message);
  });

const call = (m: LanguageModelV4) =>
  m.doGenerate({ prompt: [] } as unknown as Parameters<LanguageModelV4['doGenerate']>[0]);

describe('failoverReason', () => {
  it('fails over when a key is out of credits or rejected', () => {
    expect(failoverReason(providerError(402, 'Insufficient credits'))).toBe('credits');
    expect(failoverReason(providerError(401, 'User not found'))).toBe('auth');
    expect(failoverReason(providerError(403, 'Key disabled'))).toBe('auth');
  });

  it("doesn't for rate limits, our request, OpenRouter outages, or moderation", () => {
    expect(failoverReason(providerError(429))).toBeNull();
    expect(failoverReason(providerError(400))).toBeNull();
    expect(failoverReason(providerError(503))).toBeNull();
    expect(failoverReason(providerError(403, 'Your input was flagged by moderation'))).toBeNull();
    expect(failoverReason(new Error('fetch failed'))).toBeNull();
  });
});

describe('failoverLanguageModel', () => {
  it('serves the call from the backup when our key is out of credits, marked as backup', async () => {
    const primary = failing(402, 'Insufficient credits');
    const backup = model(async () => ok());
    const onFailover = vi.fn();
    const m = failoverLanguageModel({
      primary: primary.model,
      backup: backup.model,
      breaker: new PrimaryKeyBreaker(),
      onFailover,
    });
    const result = (await call(m)) as { providerMetadata?: unknown };
    expect(result.providerMetadata).toEqual({ tently: { keyAccount: 'backup' } });
    expect(onFailover).toHaveBeenCalledWith({
      reason: 'credits',
      status: 402,
      model: 'anthropic/claude-sonnet-5.5',
    });
  });

  it('leaves a 429 to the SDK retries: no failover, breaker stays closed', async () => {
    const primary = failing(429);
    const backup = model(async () => ok());
    const breaker = new PrimaryKeyBreaker();
    const m = failoverLanguageModel({ primary: primary.model, backup: backup.model, breaker });
    await expect(call(m)).rejects.toMatchObject({ statusCode: 429 });
    expect(backup.doGenerate).not.toHaveBeenCalled();
    expect(breaker.isOpen()).toBe(false);
  });

  it('skips our key while the breaker is open, then tries it again', async () => {
    let now = 0;
    const breaker = new PrimaryKeyBreaker(() => now);
    const primary = failing(402);
    const backup = model(async () => ok());
    const m = failoverLanguageModel({ primary: primary.model, backup: backup.model, breaker });

    await call(m);
    await call(m);
    expect(primary.doGenerate).toHaveBeenCalledTimes(1);
    expect(backup.doGenerate).toHaveBeenCalledTimes(2);

    now += KEY_FAILURE_COOLDOWN_MS + 1;
    await call(m);
    expect(primary.doGenerate).toHaveBeenCalledTimes(2);
  });

  it('while open, a backup with a bad key sends the call back to ours — and closes the breaker', async () => {
    const breaker = new PrimaryKeyBreaker();
    breaker.trip();
    const primary = model(async () => ok());
    const backup = failing(402, 'backup account empty');
    const m = failoverLanguageModel({ primary: primary.model, backup: backup.model, breaker });

    await expect(call(m)).resolves.toMatchObject({ content: [{ text: 'ok' }] });
    expect(breaker.isOpen()).toBe(false);
    await call(m);
    expect(backup.doGenerate).toHaveBeenCalledOnce();
  });

  it('reports a trip once, however many calls were in flight', async () => {
    const primary = failing(402);
    const backup = model(async () => ok());
    const onFailover = vi.fn();
    const m = failoverLanguageModel({
      primary: primary.model,
      backup: backup.model,
      breaker: new PrimaryKeyBreaker(),
      onFailover,
    });
    await Promise.all([call(m), call(m), call(m)]);
    expect(onFailover).toHaveBeenCalledOnce();
  });

  it('rethrows anything that is not a key problem, without touching the backup', async () => {
    const primary = failing(503);
    const backup = model(async () => ok());
    const m = failoverLanguageModel({
      primary: primary.model,
      backup: backup.model,
      breaker: new PrimaryKeyBreaker(),
    });
    await expect(call(m)).rejects.toMatchObject({ statusCode: 503 });
    expect(backup.doGenerate).not.toHaveBeenCalled();
  });

  it('fails a stream over when it fails to start, and survives a throwing reporter', async () => {
    const primary = failing(402);
    const backup = model(async () => ({ stream: 'from-backup' }));
    const m = failoverLanguageModel({
      primary: primary.model,
      backup: backup.model,
      breaker: new PrimaryKeyBreaker(),
      onFailover: () => {
        throw new Error('reporter down');
      },
    });
    const res = await m.doStream({ prompt: [] } as unknown as Parameters<
      LanguageModelV4['doStream']
    >[0]);
    expect(res).toEqual({ stream: 'from-backup' });
  });
});

describe('checkFallbackKey', () => {
  /** OpenRouter answering `GET /key` with `key`, and each model probe with `probe(model)`. */
  function openRouter(
    key: { status: number; body?: unknown },
    probe: (model: string) => number = () => 200,
  ) {
    return vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/key')) {
        return new Response(JSON.stringify(key.body ?? { data: { limit_remaining: null } }), {
          status: key.status,
        });
      }
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      return new Response('{}', { status: probe(model) });
    }) as unknown as typeof globalThis.fetch;
  }
  const check = (fetch: typeof globalThis.fetch) =>
    checkFallbackKey({
      apiKey: 'sk-or-v1-backup',
      baseUrl: 'https://openrouter.ai/api/v1',
      models: ['anthropic/claude-haiku-4.5', 'anthropic/claude-sonnet-5.5'],
      fetch,
    });

  it('passes a valid key that can route every model', async () => {
    expect(await check(openRouter({ status: 200 }))).toBeNull();
  });

  it('catches an invalid key, a used-up cap, an empty account and a model it cannot route', async () => {
    expect(await check(openRouter({ status: 401 }))).toMatchObject({ problem: 'invalid' });
    expect(
      await check(openRouter({ status: 200, body: { data: { limit_remaining: 0 } } })),
    ).toMatchObject({ problem: 'no_credits' });
    expect(await check(openRouter({ status: 200 }, () => 402))).toMatchObject({
      problem: 'no_credits',
    });
    expect(
      await check(openRouter({ status: 200 }, (m) => (m.includes('sonnet') ? 404 : 200))),
    ).toEqual({ problem: 'model_unavailable', detail: 'anthropic/claude-sonnet-5.5' });
  });

  it('reports a network failure as unreachable instead of throwing', async () => {
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof globalThis.fetch;
    expect(await check(down)).toEqual({ problem: 'unreachable', detail: 'network error' });
  });
});

describe('buildLlmRouter failover (over the real OpenRouter provider)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** OpenRouter as `fetch` sees it: each key answers with its next status (then 200s). */
  function openRouterAnswering(statusesByKey: Record<string, number[]>) {
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const key = new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? '';
        seen.push(key);
        const status = statusesByKey[key]?.shift() ?? 200;
        if (status !== 200) {
          return new Response(
            JSON.stringify({ error: { message: `status ${status}`, code: status } }),
            {
              status,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'gen-1',
            model: 'anthropic/claude-haiku-4.5',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `served by ${key}` },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    return seen;
  }

  const env = {
    OPENROUTER_API_KEY: 'sk-or-v1-primary',
    OPENROUTER_API_KEY_FALLBACK: 'sk-or-v1-backup',
  };

  it('moves a call to the backup when our key is out of credits, and records whose account paid', async () => {
    const seen = openRouterAnswering({ 'sk-or-v1-primary': [402] });
    const onKeyFailover = vi.fn();
    const router = buildLlmRouter({ env, onKeyFailover });
    expect(router.failoverConfigured).toBe(true);

    const res = await generateText({
      model: router.getModel('classification'),
      prompt: 'hi',
      maxRetries: 0,
    });
    expect(res.text).toBe('served by sk-or-v1-backup');
    expect(seen).toEqual(['sk-or-v1-primary', 'sk-or-v1-backup']);
    expect(onKeyFailover).toHaveBeenCalledWith(expect.objectContaining({ reason: 'credits' }));
    expect(router.metrics.events.at(-1)).toMatchObject({
      keySource: 'platform',
      keyAccount: 'backup',
    });
  });

  it('rides out a 429 on our key with the SDK retries, even with a broken backup', async () => {
    // The review's case: our key 429 once then fine, the backup out of credits.
    const seen = openRouterAnswering({ 'sk-or-v1-primary': [429], 'sk-or-v1-backup': [402, 402] });
    const router = buildLlmRouter({ env });
    const model = router.getModel('classification');
    const first = await generateText({ model, prompt: 'hi', maxRetries: 2 });
    expect(first.text).toBe('served by sk-or-v1-primary');
    const next = await generateText({ model, prompt: 'hi', maxRetries: 2 });
    expect(next.text).toBe('served by sk-or-v1-primary');
    expect(seen).not.toContain('sk-or-v1-backup');
    expect(router.metrics.events.at(-1)?.keyAccount).toBeUndefined();
  });

  it("never moves a workspace's own key to ours", async () => {
    const seen = openRouterAnswering({ 'sk-or-v1-workspace': [402] });
    const router = buildLlmRouter({ env, resolveOrgApiKey: async () => 'sk-or-v1-workspace' });
    const err = await generateText({
      model: router.getModel('classification', { orgId: 'org-1' }),
      prompt: 'hi',
      maxRetries: 0,
    }).catch((e: unknown) => e);
    expect(seen).toEqual(['sk-or-v1-workspace']);
    expect(classifyFailure(err).kind).toBe('llm_org_key');
  });

  it('is off without a backup key', () => {
    expect(
      buildLlmRouter({ env: { OPENROUTER_API_KEY: 'sk-or-v1-primary' } }).failoverConfigured,
    ).toBe(false);
  });
});
