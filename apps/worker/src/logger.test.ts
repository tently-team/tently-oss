import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The logger is the choke point for the "worker logs never emit plaintext
 * secrets" decision: every composed line runs through `redactSecrets` before it
 * is written, so a caller that forgets to redact a token/URL field still can't
 * leak it. These tests assert that guarantee on both the JSON and pretty paths.
 */
describe('worker log redaction', () => {
  afterEach(() => vi.restoreAllMocks());

  it('strips a tokenized clone URL passed in a field (JSON path)', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { log } = await import('./logger.js');
    log.info('cloning', {
      url: 'https://x-access-token:ghs_abcdefghij1234567890@github.com/o/r.git',
    });
    const line = spy.mock.calls[0]![0] as string;
    expect(line).not.toContain('ghs_abcdefghij1234567890');
    expect(line).toContain('x-access-token:***@');
  });

  it('strips a bare token, including inside a nested object field', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { log } = await import('./logger.js');
    log.error('boom', { detail: { token: 'ghs_abcdefghij1234567890' } });
    const line = spy.mock.calls[0]![0] as string;
    expect(line).not.toContain('ghs_abcdefghij1234567890');
    expect(line).toContain('ghs_***');
  });

  describe('pretty path', () => {
    beforeEach(() => vi.resetModules());
    afterEach(() => {
      vi.resetModules();
      // '' reads the same as unset for the PRETTY check under NODE_ENV=test.
      process.env.LOG_PRETTY = '';
    });

    it('redacts the composed pretty line too', async () => {
      process.env.LOG_PRETTY = '1';
      const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { log } = await import('./logger.js');
      log.info('cloning', { token: 'ghs_abcdefghij1234567890' });
      const line = spy.mock.calls[0]![0] as string;
      expect(line).not.toContain('ghs_abcdefghij1234567890');
      expect(line).toContain('ghs_***');
    });
  });
});
