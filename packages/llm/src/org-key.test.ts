import { generateText } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildLlmRouter } from './factory.js';
import { noopLanguageModel } from './model.js';
import { type LanguageModelV4, cachedOrgKeyResolver, lazyLanguageModel } from './org-key.js';

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';

describe('cachedOrgKeyResolver', () => {
  it('caches per org within the TTL and refreshes after it', async () => {
    let t = 0;
    const resolve = vi.fn(async (orgId: string) => `key-${orgId}-${t}`);
    const cached = cachedOrgKeyResolver(resolve, { ttlMs: 1000, now: () => t });

    expect(await cached(ORG_A)).toBe(`key-${ORG_A}-0`);
    t = 999;
    expect(await cached(ORG_A)).toBe(`key-${ORG_A}-0`);
    expect(resolve).toHaveBeenCalledTimes(1);

    await cached(ORG_B);
    expect(resolve).toHaveBeenCalledTimes(2);

    t = 1000;
    expect(await cached(ORG_A)).toBe(`key-${ORG_A}-1000`);
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it('dedupes concurrent lookups for the same org', async () => {
    let release: (v: string) => void = () => {};
    const resolve = vi.fn(
      () =>
        new Promise<string>((r) => {
          release = r;
        }),
    );
    const cached = cachedOrgKeyResolver(resolve);
    const all = Promise.all([cached(ORG_A), cached(ORG_A), cached(ORG_A)]);
    release('sk-or-v1-a');
    expect(await all).toEqual(['sk-or-v1-a', 'sk-or-v1-a', 'sk-or-v1-a']);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('does not cache failures', async () => {
    const resolve = vi
      .fn<(orgId: string) => Promise<string | null>>()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce('sk-or-v1-a');
    const cached = cachedOrgKeyResolver(resolve);
    await expect(cached(ORG_A)).rejects.toThrow('db down');
    expect(await cached(ORG_A)).toBe('sk-or-v1-a');
  });

  it('normalizes an empty key to null', async () => {
    const cached = cachedOrgKeyResolver(async () => '');
    expect(await cached(ORG_A)).toBeNull();
  });
});

describe('lazyLanguageModel', () => {
  it('reports static identity and delegates calls to the resolved model', async () => {
    const inner = noopLanguageModel('inner') as LanguageModelV4;
    const resolve = vi.fn(async () => inner);
    const model = lazyLanguageModel({ provider: 'openrouter', modelId: 'm', resolve });
    expect(model).toMatchObject({ specificationVersion: 'v4', provider: 'openrouter' });
    expect(resolve).not.toHaveBeenCalled();

    const result = await generateText({ model, prompt: 'hi' });
    expect(result.text).toBe('');
    expect(resolve).toHaveBeenCalled();
  });
});

/**
 * A fetch stub standing in for OpenRouter's chat-completions endpoint: records
 * the bearer token of every request and answers with a minimal completion.
 */
function stubOpenRouter() {
  const keys: string[] = [];
  const fetchStub = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    keys.push((headers.get('authorization') ?? '').replace(/^Bearer /, ''));
    return new Response(
      JSON.stringify({
        id: 'gen-1',
        object: 'chat.completion',
        created: 0,
        model: 'anthropic/claude-haiku-4.5',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  vi.stubGlobal('fetch', fetchStub);
  return { keys, fetchStub };
}

describe('buildLlmRouter with resolveOrgApiKey (BYOK)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("bills an org's own key when it has one, and tags the trace", async () => {
    const { keys } = stubOpenRouter();
    const router = buildLlmRouter({
      env: { OPENROUTER_API_KEY: 'sk-or-platform' },
      resolveOrgApiKey: async (orgId) => (orgId === ORG_A ? 'sk-or-org-a' : null),
    });

    await generateText({
      model: router.getModel('classification', { orgId: ORG_A }),
      prompt: 'hi',
    });
    await generateText({
      model: router.getModel('classification', { orgId: ORG_B }),
      prompt: 'hi',
    });
    await generateText({ model: router.getModel('classification'), prompt: 'hi' });

    expect(keys).toEqual(['sk-or-org-a', 'sk-or-platform', 'sk-or-platform']);
    expect(router.metrics.events.map((e) => [e.attribution.orgId, e.keySource])).toEqual([
      [ORG_A, 'org'],
      [ORG_B, 'platform'],
      [undefined, 'platform'],
    ]);
  });

  it('serves BYOK orgs even when the platform key is absent', async () => {
    const { keys } = stubOpenRouter();
    const router = buildLlmRouter({
      env: {},
      resolveOrgApiKey: async (orgId) => (orgId === ORG_A ? 'sk-or-org-a' : null),
    });
    expect(router.configured).toBe(true);
    expect(router.platformConfigured).toBe(false);

    const byok = await generateText({
      model: router.getModel('judge', { orgId: ORG_A }),
      prompt: 'hi',
    });
    expect(byok.text).toBe('ok');

    // No org key and no platform key → the no-op model (empty, no network).
    const fallback = await generateText({
      model: router.getModel('judge', { orgId: ORG_B }),
      prompt: 'hi',
    });
    expect(fallback.text).toBe('');
    expect(router.getModel('judge').provider).toBe('noop');
    expect(keys).toEqual(['sk-or-org-a']);
  });

  it('resolves the key once per org across calls within the TTL', async () => {
    stubOpenRouter();
    const resolve = vi.fn(async () => 'sk-or-org-a');
    const router = buildLlmRouter({ env: {}, resolveOrgApiKey: resolve });
    const model = router.getModel('classification', { orgId: ORG_A });
    await Promise.all([
      generateText({ model, prompt: 'a' }),
      generateText({ model, prompt: 'b' }),
      generateText({ model: router.getModel('judge', { orgId: ORG_A }), prompt: 'c' }),
    ]);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('follows a replaced key once the cache expires', async () => {
    const { keys } = stubOpenRouter();
    let current = 'sk-or-old';
    const router = buildLlmRouter({
      env: {},
      resolveOrgApiKey: async () => current,
      orgKeyCacheTtlMs: 0,
    });
    const model = router.getModel('classification', { orgId: ORG_A });
    await generateText({ model, prompt: 'a' });
    current = 'sk-or-new';
    await generateText({ model, prompt: 'b' });
    expect(keys).toEqual(['sk-or-old', 'sk-or-new']);
  });
});
