import { describe, expect, it } from 'vitest';
import { DEV_SESSION_SECRET, loadConfig } from './config.js';

describe('loadConfig SESSION_SECRET', () => {
  it('falls back to the dev secret outside production', () => {
    expect(loadConfig({ NODE_ENV: 'development' }).SESSION_SECRET).toBe(DEV_SESSION_SECRET);
  });

  it('refuses to boot production on the public dev secret', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/SESSION_SECRET/);
    expect(() =>
      loadConfig({ NODE_ENV: 'production', SESSION_SECRET: DEV_SESSION_SECRET }),
    ).toThrow(/SESSION_SECRET/);
  });

  it('accepts a real secret in production', () => {
    const secret = 'a'.repeat(16) + 'b'.repeat(16);
    expect(loadConfig({ NODE_ENV: 'production', SESSION_SECRET: secret }).SESSION_SECRET).toBe(
      secret,
    );
  });
});
