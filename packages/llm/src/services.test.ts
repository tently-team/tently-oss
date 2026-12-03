import type { LanguageModel } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import type { GetModel } from './factory.js';
import { classifyServices } from './services.js';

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

describe('classifyServices', () => {
  it('normalizes a detected manifest: slugs keys, trims, keeps globs', async () => {
    const out = await classifyServices({
      getModel: getModelReturning({
        services: [
          {
            key: 'Backend API',
            label: '  Backend API  ',
            description: '  Fastify + worker  ',
            globs: [' apps/api/** ', 'apps/worker/**'],
          },
          { key: 'frontend', label: 'Frontend', description: '', globs: ['apps/web/**'] },
        ],
      }),
      systemPrompt: 'detect',
      structure: 'apps/api (fastify)\napps/web (next)\napps/worker',
    });
    expect(out).toEqual([
      {
        key: 'backend-api',
        label: 'Backend API',
        description: 'Fastify + worker',
        globs: ['apps/api/**', 'apps/worker/**'],
      },
      { key: 'frontend', label: 'Frontend', description: '', globs: ['apps/web/**'] },
    ]);
  });

  it('drops services with no label or no usable globs', async () => {
    const out = await classifyServices({
      getModel: getModelReturning({
        services: [
          { key: 'ok', label: 'Kept', description: '', globs: ['packages/**'] },
          { key: 'no-globs', label: 'No globs', description: '', globs: [] },
          { key: 'blank-globs', label: 'Blank globs', description: '', globs: ['  '] },
          { key: 'no-label', label: '  ', description: '', globs: ['apps/x/**'] },
        ],
      }),
      systemPrompt: 'detect',
      structure: 'stuff',
    });
    expect(out).toEqual([{ key: 'ok', label: 'Kept', description: '', globs: ['packages/**'] }]);
  });

  it('de-duplicates colliding keys', async () => {
    const out = await classifyServices({
      getModel: getModelReturning({
        services: [
          { key: 'svc', label: 'One', description: '', globs: ['a/**'] },
          { key: 'svc', label: 'Two', description: '', globs: ['b/**'] },
        ],
      }),
      systemPrompt: 'detect',
      structure: 'stuff',
    });
    expect(out.map((s) => s.key)).toEqual(['svc', 'svc-2']);
  });

  it('returns [] for empty structure without calling the model', async () => {
    const getModel = vi.fn(getModelReturning({ services: [] }));
    const out = await classifyServices({ getModel, systemPrompt: 'd', structure: '   ' });
    expect(out).toEqual([]);
    expect(getModel).not.toHaveBeenCalled();
  });

  it('never throws on a provider error — reports via onError and returns []', async () => {
    const onError = vi.fn();
    const out = await classifyServices({
      getModel: getModelThrowing(),
      systemPrompt: 'd',
      structure: 'apps/api',
      maxRetries: 0,
      onError,
    });
    expect(out).toEqual([]);
    expect(onError).toHaveBeenCalledOnce();
  });
});
