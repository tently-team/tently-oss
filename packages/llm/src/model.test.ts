import type { OpenRouterProvider } from '@openrouter/ai-sdk-provider';
import { ContextBudgetExceeded, classifyFailure } from '@repo/core';
import { APICallError, generateText } from 'ai';
import type { LanguageModel } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { loadLlmConfig } from './config.js';
import { InMemoryCostSink } from './cost.js';
import { buildLanguageModel, noopLanguageModel } from './model.js';

/** A provider whose `.chat` records the settings it was handed and returns a no-op model. */
function fakeProvider() {
  const chat = vi.fn((_slug: string, _settings: unknown) => noopLanguageModel('fake'));
  return { provider: { chat } as unknown as OpenRouterProvider, chat };
}

const baseEnv = { OPENROUTER_API_KEY: 'test-key' };

describe('reasoning effort config', () => {
  it('defaults the judge tier to medium and leaves classification unset', () => {
    const cfg = loadLlmConfig(baseEnv);
    expect(cfg.reasoningEffort.judge).toBe('medium');
    expect(cfg.reasoningEffort.classification).toBeUndefined();
  });

  it('honors LLM_REASONING_JUDGE overrides (case-insensitive) and ignores garbage', () => {
    expect(loadLlmConfig({ ...baseEnv, LLM_REASONING_JUDGE: 'HIGH' }).reasoningEffort.judge).toBe(
      'high',
    );
    expect(loadLlmConfig({ ...baseEnv, LLM_REASONING_JUDGE: 'none' }).reasoningEffort.judge).toBe(
      'none',
    );
    // 'default' resets to the tier default; an unknown value also falls back.
    expect(
      loadLlmConfig({ ...baseEnv, LLM_REASONING_JUDGE: 'default' }).reasoningEffort.judge,
    ).toBe('medium');
    expect(loadLlmConfig({ ...baseEnv, LLM_REASONING_JUDGE: 'bogus' }).reasoningEffort.judge).toBe(
      'medium',
    );
  });
});

describe('buildLanguageModel reasoning wiring', () => {
  it('forwards reasoning.effort to the provider for the judge tier', () => {
    const { provider, chat } = fakeProvider();
    buildLanguageModel({
      config: loadLlmConfig(baseEnv),
      sink: new InMemoryCostSink(),
      tier: 'judge',
      provider,
    });
    const [, settings] = chat.mock.calls[0]!;
    expect(settings).toMatchObject({ reasoning: { effort: 'medium' } });
  });

  it('omits the reasoning param when the tier has no effort set (classification)', () => {
    const { provider, chat } = fakeProvider();
    buildLanguageModel({
      config: loadLlmConfig(baseEnv),
      sink: new InMemoryCostSink(),
      tier: 'classification',
      provider,
    });
    const [, settings] = chat.mock.calls[0]!;
    expect(settings).not.toHaveProperty('reasoning');
  });
});

describe('buildLanguageModel prompt-cache session pinning', () => {
  it('pins session_id to attribution.traceId so sibling hypothesis calls share a cache', () => {
    const { provider, chat } = fakeProvider();
    buildLanguageModel({
      config: loadLlmConfig(baseEnv),
      sink: new InMemoryCostSink(),
      tier: 'classification',
      attribution: { traceId: 'review-trace-abc', stage: 'investigate:h1' },
      provider,
    });
    const [, settings] = chat.mock.calls[0]!;
    expect(settings).toMatchObject({
      cache_control: { type: 'ephemeral' },
      extraBody: { session_id: 'review-trace-abc' },
    });
  });

  it('omits session_id when no traceId is attributed (no session to pin to)', () => {
    const { provider, chat } = fakeProvider();
    buildLanguageModel({
      config: loadLlmConfig(baseEnv),
      sink: new InMemoryCostSink(),
      tier: 'classification',
      attribution: { stage: 'investigate:h1' },
      provider,
    });
    const [, settings] = chat.mock.calls[0]!;
    expect(settings).not.toHaveProperty('extraBody');
  });

  it('omits session_id when prompt caching is disabled entirely', () => {
    const { provider, chat } = fakeProvider();
    buildLanguageModel({
      config: loadLlmConfig({ ...baseEnv, LLM_PROMPT_CACHE: 'false' }),
      sink: new InMemoryCostSink(),
      tier: 'classification',
      attribution: { traceId: 'review-trace-abc' },
      provider,
    });
    const [, settings] = chat.mock.calls[0]!;
    expect(settings).not.toHaveProperty('extraBody');
  });
});

/**
 * A `LanguageModel` (v4) whose `doGenerate` is a `vi.fn` that always
 * succeeds with an empty completion, so its call args can be inspected.
 */
function fakeGeneratingModel(): { model: LanguageModel; doGenerate: ReturnType<typeof vi.fn> } {
  const doGenerate = vi.fn(async () => ({
    content: [],
    finishReason: { unified: 'stop', raw: undefined },
    usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0 }, outputTokens: { total: 5 } },
    warnings: [],
  }));
  const model = {
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    doGenerate,
    async doStream() {
      throw new Error('not used');
    },
  } as unknown as LanguageModel;
  return { model, doGenerate };
}

describe('buildLanguageModel prompt-cache system-message tagging', () => {
  it('tags the resolved system message with an explicit cache breakpoint when caching is enabled', async () => {
    const { model: fakeBaseModel, doGenerate } = fakeGeneratingModel();
    const provider = { chat: () => fakeBaseModel } as unknown as OpenRouterProvider;
    const model = buildLanguageModel({
      config: loadLlmConfig(baseEnv),
      sink: new InMemoryCostSink(),
      tier: 'classification',
      attribution: { traceId: 'review-trace-abc' },
      provider,
    });

    await generateText({ model, system: 'shared system prompt', prompt: 'unique tail' });

    const calledParams = doGenerate.mock.calls[0]![0];
    const systemMessage = calledParams.prompt.find((m: { role: string }) => m.role === 'system');
    expect(systemMessage.providerOptions).toEqual({
      openrouter: { cacheControl: { type: 'ephemeral' } },
    });
  });

  it('puts a second breakpoint on the last part of the last message', async () => {
    const { model: fakeBaseModel, doGenerate } = fakeGeneratingModel();
    const provider = { chat: () => fakeBaseModel } as unknown as OpenRouterProvider;
    const model = buildLanguageModel({
      config: loadLlmConfig(baseEnv),
      sink: new InMemoryCostSink(),
      tier: 'judge',
      provider,
    });

    await generateText({ model, system: 'shared system prompt', prompt: 'unique tail' });

    const prompt = doGenerate.mock.calls[0]![0].prompt;
    const last = prompt[prompt.length - 1];
    expect(last.role).toBe('user');
    expect(last.content.at(-1).providerOptions).toEqual({
      openrouter: { cacheControl: { type: 'ephemeral' } },
    });
  });

  it('tags only the last of several parallel tool results', async () => {
    const { model: fakeBaseModel, doGenerate } = fakeGeneratingModel();
    const provider = { chat: () => fakeBaseModel } as unknown as OpenRouterProvider;
    const model = buildLanguageModel({
      config: loadLlmConfig(baseEnv),
      sink: new InMemoryCostSink(),
      tier: 'judge',
      provider,
    });
    const result = (id: string) => ({
      type: 'tool-result' as const,
      toolCallId: id,
      toolName: 'read',
      output: { type: 'text' as const, value: id },
    });

    await generateText({
      model,
      system: 'shared system prompt',
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', toolCallId: 'a', toolName: 'read', input: {} },
            { type: 'tool-call', toolCallId: 'b', toolName: 'read', input: {} },
          ],
        },
        { role: 'tool', content: [result('a'), result('b')] },
      ],
    });

    const prompt = doGenerate.mock.calls[0]![0].prompt;
    const tool = prompt[prompt.length - 1];
    expect(tool.role).toBe('tool');
    expect(tool.content[0].providerOptions?.openrouter?.cacheControl).toBeUndefined();
    expect(tool.content[1].providerOptions?.openrouter?.cacheControl).toEqual({
      type: 'ephemeral',
    });
  });

  it('leaves the system message untagged when caching is disabled', async () => {
    const { model: fakeBaseModel, doGenerate } = fakeGeneratingModel();
    const provider = { chat: () => fakeBaseModel } as unknown as OpenRouterProvider;
    const model = buildLanguageModel({
      config: loadLlmConfig({ ...baseEnv, LLM_PROMPT_CACHE: 'false' }),
      sink: new InMemoryCostSink(),
      tier: 'classification',
      attribution: { traceId: 'review-trace-abc' },
      provider,
    });

    await generateText({ model, system: 'shared system prompt', prompt: 'unique tail' });

    const calledParams = doGenerate.mock.calls[0]![0];
    const systemMessage = calledParams.prompt.find((m: { role: string }) => m.role === 'system');
    expect(systemMessage.providerOptions).toBeUndefined();
    expect(calledParams.prompt.at(-1).content.at(-1).providerOptions).toBeUndefined();
  });
});

describe('temperature config', () => {
  it('pins both tiers to 0 — extraction and judging are not creative work', () => {
    const cfg = loadLlmConfig(baseEnv);
    expect(cfg.temperature.classification).toBe(0);
    expect(cfg.temperature.judge).toBe(0);
  });

  it('honors overrides, resets on "default", and clears on "none"', () => {
    expect(
      loadLlmConfig({ ...baseEnv, LLM_TEMPERATURE_CLASSIFICATION: '0.3' }).temperature
        .classification,
    ).toBe(0.3);
    expect(loadLlmConfig({ ...baseEnv, LLM_TEMPERATURE_JUDGE: '1' }).temperature.judge).toBe(1);
    expect(
      loadLlmConfig({ ...baseEnv, LLM_TEMPERATURE_CLASSIFICATION: 'default' }).temperature
        .classification,
    ).toBe(0);
    expect(
      loadLlmConfig({ ...baseEnv, LLM_TEMPERATURE_CLASSIFICATION: 'none' }).temperature
        .classification,
    ).toBeUndefined();
  });

  it('falls back on out-of-range or unparseable values rather than forwarding them', () => {
    for (const bad of ['-1', '5', 'hot', '']) {
      expect(
        loadLlmConfig({ ...baseEnv, LLM_TEMPERATURE_CLASSIFICATION: bad }).temperature
          .classification,
      ).toBe(0);
    }
  });
});

describe('buildLanguageModel temperature wiring', () => {
  it('applies the tier temperature to the provider call', async () => {
    const { model: fakeBaseModel, doGenerate } = fakeGeneratingModel();
    const provider = { chat: () => fakeBaseModel } as unknown as OpenRouterProvider;
    const model = buildLanguageModel({
      config: loadLlmConfig(baseEnv),
      sink: new InMemoryCostSink(),
      tier: 'classification',
      provider,
    });

    await generateText({ model, system: 'sys', prompt: 'mine this' });

    expect(doGenerate.mock.calls[0]![0].temperature).toBe(0);
  });

  it('never overrides a temperature the caller set explicitly', async () => {
    const { model: fakeBaseModel, doGenerate } = fakeGeneratingModel();
    const provider = { chat: () => fakeBaseModel } as unknown as OpenRouterProvider;
    const model = buildLanguageModel({
      config: loadLlmConfig({ ...baseEnv, LLM_TEMPERATURE_CLASSIFICATION: '0.2' }),
      sink: new InMemoryCostSink(),
      tier: 'classification',
      provider,
    });

    await generateText({ model, system: 'sys', prompt: 'mine this', temperature: 0.9 });

    expect(doGenerate.mock.calls[0]![0].temperature).toBe(0.9);
  });

  it('sends no temperature when a tier is explicitly cleared with "none"', async () => {
    const { model: fakeBaseModel, doGenerate } = fakeGeneratingModel();
    const provider = { chat: () => fakeBaseModel } as unknown as OpenRouterProvider;
    const model = buildLanguageModel({
      config: loadLlmConfig({ ...baseEnv, LLM_TEMPERATURE_JUDGE: 'none' }),
      sink: new InMemoryCostSink(),
      tier: 'judge',
      provider,
    });

    await generateText({ model, system: 'sys', prompt: 'judge this' });

    expect(doGenerate.mock.calls[0]![0].temperature).toBeUndefined();
  });
});

/**
 * A `LanguageModel` (v4) whose `doGenerate` is a `vi.fn` that always throws.
 * Used to prove the pre-flight context-budget guard runs *before* any
 * provider call: if the guard fired first, this spy is never invoked.
 */
function throwingLanguageModel(): { model: LanguageModel; doGenerate: ReturnType<typeof vi.fn> } {
  const doGenerate = vi.fn(async () => {
    throw new Error('doGenerate must not be called once the budget guard has thrown');
  });
  const model = {
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'throwing',
    supportedUrls: {},
    doGenerate,
    async doStream() {
      throw new Error('not used');
    },
  } as unknown as LanguageModel;
  return { model, doGenerate };
}

describe('pre-flight context-budget guard', () => {
  it('rejects with ContextBudgetExceeded before the provider is ever called', async () => {
    const { model: fakeBaseModel, doGenerate } = throwingLanguageModel();
    const chat = vi.fn(() => fakeBaseModel);
    const provider = { chat } as unknown as OpenRouterProvider;

    const config = loadLlmConfig({
      ...baseEnv,
      // Tiny context window so a normal-sized prompt blows the budget.
      LLM_CONTEXT_WINDOW_JUDGE: '100',
    });
    const model = buildLanguageModel({
      config,
      sink: new InMemoryCostSink(),
      tier: 'judge',
      provider,
    });

    // Long enough prompt that estimateTokens(prompt) alone exceeds the 100-token window.
    const longPrompt = 'a very long prompt that keeps going '.repeat(50);

    await expect(
      generateText({ model, prompt: longPrompt, maxOutputTokens: 50 }),
    ).rejects.toBeInstanceOf(ContextBudgetExceeded);

    expect(doGenerate).not.toHaveBeenCalled();
  });
});

describe('failed calls say whose key they used', () => {
  /** A base model whose every call fails the way OpenRouter does on an empty balance. */
  function outOfCreditsModel(): LanguageModel {
    return {
      specificationVersion: 'v4',
      provider: 'fake',
      modelId: 'fake',
      supportedUrls: {},
      async doGenerate() {
        throw new APICallError({
          message: 'Insufficient credits',
          url: 'https://openrouter.ai/api/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 402,
          isRetryable: false,
        });
      },
      async doStream() {
        throw new Error('not used');
      },
    } as unknown as LanguageModel;
  }

  for (const keySource of ['org', 'platform'] as const) {
    it(`marks a ${keySource}-key failure so it classifies right`, async () => {
      const provider = { chat: () => outOfCreditsModel() } as unknown as OpenRouterProvider;
      const model = buildLanguageModel({
        config: loadLlmConfig(baseEnv),
        sink: new InMemoryCostSink(),
        tier: 'classification',
        provider,
        keySource,
      });
      const err = await generateText({ model, prompt: 'hi', maxRetries: 0 }).catch((e) => e);
      expect(classifyFailure(err).kind).toBe(
        keySource === 'org' ? 'llm_org_key' : 'llm_unavailable',
      );
    });
  }
});
