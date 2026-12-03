import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertNoSecrets, llmConfigFileSchema, loadLlmConfigFile } from './config-file.js';
import { loadLlmConfig } from './config.js';

const baseEnv = { OPENROUTER_API_KEY: 'test-key' };

describe('llm.config.json precedence', () => {
  it('uses the file when the environment says nothing', () => {
    const cfg = loadLlmConfig(baseEnv, {
      tiers: { judge: { model: 'anthropic/claude-opus-5', temperature: 0.2 } },
    });
    expect(cfg.models.judge).toBe('anthropic/claude-opus-5');
    expect(cfg.temperature.judge).toBe(0.2);
  });

  it('lets the environment override the file, so one deploy can differ', () => {
    const cfg = loadLlmConfig(
      { ...baseEnv, LLM_MODEL_JUDGE: 'anthropic/claude-haiku-4.5', LLM_TEMPERATURE_JUDGE: '1' },
      { tiers: { judge: { model: 'anthropic/claude-opus-5', temperature: 0 } } },
    );
    expect(cfg.models.judge).toBe('anthropic/claude-haiku-4.5');
    expect(cfg.temperature.judge).toBe(1);
  });

  it('falls back to built-in defaults for anything the file omits', () => {
    const cfg = loadLlmConfig(baseEnv, { tiers: { judge: { temperature: 0.1 } } });
    expect(cfg.temperature.judge).toBe(0.1);
    // Untouched by the partial file.
    expect(cfg.models.classification).toBe('anthropic/claude-haiku-4.5');
    expect(cfg.temperature.classification).toBe(0);
  });

  it('treats an absent file as "all defaults" rather than an error', () => {
    const cfg = loadLlmConfig(baseEnv, null);
    expect(cfg.temperature.classification).toBe(0);
    expect(cfg.models.judge).toBe('anthropic/claude-sonnet-5.5');
  });

  it('distinguishes an explicit null from an absent key', () => {
    // null = send no reasoning parameter at all. Haiku rejects `effort`, so the
    // classification tier depends on this being expressible.
    const explicitNone = loadLlmConfig(baseEnv, {
      tiers: { judge: { reasoningEffort: null } },
    });
    expect(explicitNone.reasoningEffort.judge).toBeUndefined();

    // Key absent = inherit the built-in default.
    const absent = loadLlmConfig(baseEnv, { tiers: { judge: {} } });
    expect(absent.reasoningEffort.judge).toBe('medium');
  });
});

describe('llmConfigFileSchema', () => {
  it('accepts a partial file — three lines is a valid config', () => {
    expect(() =>
      llmConfigFileSchema.parse({ tiers: { judge: { model: 'anthropic/claude-opus-5' } } }),
    ).not.toThrow();
  });

  it('rejects an out-of-range temperature rather than forwarding it', () => {
    expect(() => llmConfigFileSchema.parse({ tiers: { judge: { temperature: 5 } } })).toThrow();
  });

  it('rejects an unknown reasoning effort', () => {
    expect(() =>
      llmConfigFileSchema.parse({ tiers: { judge: { reasoningEffort: 'turbo' } } }),
    ).toThrow();
  });
});

describe('assertNoSecrets', () => {
  it('refuses a file carrying anything credential-shaped', () => {
    for (const body of [
      '{"openRouterApiKey": "sk-or-v1-abc"}',
      '{"tiers": {"judge": {"api_key": "x"}}}',
      '{"langfuseSecret": "sk-lf-1"}',
      '{"authToken": "abc"}',
    ]) {
      expect(() => assertNoSecrets(body, 'llm.config.json'), body).toThrow(/committed/);
    }
  });

  it('allows an ordinary tuning file', () => {
    expect(() =>
      assertNoSecrets('{"tiers": {"judge": {"model": "anthropic/claude-sonnet-5"}}}', 'x'),
    ).not.toThrow();
  });
});

describe("the repo's own llm.config.json", () => {
  const file = loadLlmConfigFile();

  it('is present and valid', () => {
    expect(file).not.toBeNull();
  });

  /**
   * These are the values the committed benchmarks were measured at. If someone
   * changes one, this test fails and they have to update the numbers with it —
   * which is the whole reason the tuning lives in a reviewed file.
   */
  it('pins the settings the benchmarks were measured at', () => {
    const cfg = loadLlmConfig({ OPENROUTER_API_KEY: 'x' }, file);
    expect(cfg.temperature.classification).toBe(0);
    expect(cfg.temperature.judge).toBe(0);
    // Haiku rejects `effort` outright — this must stay unset while the
    // classification tier runs a Haiku model.
    expect(cfg.reasoningEffort.classification).toBeUndefined();
    expect(cfg.reasoningEffort.judge).toBe('medium');
    expect(cfg.promptCache).toBe(true);
  });

  it('holds no secrets — it is committed', () => {
    const text = readFileSync(
      fileURLToPath(new URL('../../../llm.config.json', import.meta.url)),
      'utf8',
    );
    expect(() => assertNoSecrets(text, 'llm.config.json')).not.toThrow();
  });
});
