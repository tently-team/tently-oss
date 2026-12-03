import { afterEach, describe, expect, it } from 'vitest';
import { PACKAGE_NAME, initOtel, initSentry } from './index.js';

const savedEnv = { ...process.env };

afterEach(() => {
  process.env = { ...savedEnv };
});

describe('@repo/observability', () => {
  it('exposes its package name', () => {
    expect(PACKAGE_NAME).toBe('@repo/observability');
  });

  it('initSentry no-ops (returns false) when no DSN is configured', () => {
    process.env.SENTRY_DSN = undefined;
    expect(initSentry({ service: 'test', dsn: undefined })).toBe(false);
  });

  it('initOtel no-ops (returns false) when no OTLP endpoint is configured', () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = undefined;
    expect(initOtel({ service: 'test', endpoint: undefined })).toBe(false);
  });
});
