import { describe, expect, it } from 'vitest';
import { describeFailure, redactError, redactSecrets } from './redact.js';

describe('redactSecrets', () => {
  it('masks GitHub tokens, tokenized clone URLs and API keys', () => {
    const out = redactSecrets(
      'clone https://x-access-token:ghs_abcdefghijklmnop@github.com/o/r failed; key sk-or-v1-0123456789abcdef0123456789',
    );
    expect(out).toContain('x-access-token:***@');
    expect(out).toContain('sk-***');
    expect(out).not.toContain('ghs_abcdefghijklmnop');
    expect(out).not.toContain('0123456789abcdef');
  });
});

describe('describeFailure', () => {
  it('keeps the class, message, stack frames and cause — redacted', () => {
    const err = new TypeError('bad token ghp_abcdefghijklmnopqrst', {
      cause: new Error('socket hang up'),
    });
    const out = describeFailure(err);
    expect(out.split('\n')[0]).toBe('TypeError: bad token gh_***');
    expect(out).toMatch(/\n\s+at /);
    expect(out).toContain('Caused by Error: socket hang up');
  });

  it('never keeps the model output an AI SDK error quotes (it quotes customer code)', () => {
    const parse = Object.assign(
      new Error(
        'JSON parsing failed: Text: [{"evidence":"const SECRET_ALGO = 1"}].\nError message: x',
      ),
      { name: 'AI_JSONParseError' },
    );
    const out = describeFailure(new Error('synthesize failed', { cause: parse }));
    expect(out).toContain(
      'Caused by AI_JSONParseError: JSON parsing failed: [model output dropped]',
    );
    expect(out).not.toContain('SECRET_ALGO');
    expect(redactError(parse)).toBe('JSON parsing failed: [model output dropped]');
  });

  it('describes non-Error throws and bounds the length', () => {
    expect(describeFailure('plain')).toBe('plain');
    expect(describeFailure(new Error('x'.repeat(10_000))).length).toBe(4000);
  });
});
