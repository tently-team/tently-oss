import { describe, expect, it } from 'vitest';
import { LocalEmbedder, NoopEmbedder, OpenRouterEmbedder } from './embeddings.js';
import { buildEmbedder, buildLlmRouter } from './factory.js';

describe('buildLlmRouter', () => {
  it('is unconfigured and hands out a no-op model when OPENROUTER_API_KEY is absent', () => {
    const { getModel, configured, platformConfigured } = buildLlmRouter({ env: {} });
    expect(configured).toBe(false);
    expect(platformConfigured).toBe(false);
    expect(getModel('judge').provider).toBe('noop');
  });

  it('is configured and hands out real models when keyed', () => {
    const { getModel, configured, metrics } = buildLlmRouter({
      env: { OPENROUTER_API_KEY: 'test-key' },
    });
    expect(configured).toBe(true);
    // A real (non-noop) OpenRouter-backed model, with nothing recorded yet.
    expect(getModel('judge').provider).not.toBe('noop');
    expect(metrics.events).toHaveLength(0);
  });
});

describe('buildEmbedder', () => {
  it('defaults to a local embedder (no key needed) at the configured dimension', () => {
    const { embedder, configured } = buildEmbedder({ env: { LLM_EMBEDDING_DIM: '1536' } });
    expect(configured).toBe(true);
    expect(embedder).toBeInstanceOf(LocalEmbedder);
    expect(embedder.dimension).toBe(1536);
  });

  it('returns a NoopEmbedder when provider is openrouter but the key is absent', () => {
    const { embedder, configured } = buildEmbedder({
      env: { LLM_EMBEDDING_PROVIDER: 'openrouter', LLM_EMBEDDING_DIM: '768' },
    });
    expect(configured).toBe(false);
    expect(embedder).toBeInstanceOf(NoopEmbedder);
    expect(embedder.dimension).toBe(768);
  });

  it('returns a real OpenRouter embedder when provider is openrouter and keyed', () => {
    const { embedder, configured, metrics } = buildEmbedder({
      env: { LLM_EMBEDDING_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'test-key' },
    });
    expect(configured).toBe(true);
    expect(embedder).toBeInstanceOf(OpenRouterEmbedder);
    expect(embedder.dimension).toBe(1536);
    expect(metrics.events).toHaveLength(0);
  });
});
