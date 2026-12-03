import { describe, expect, it } from 'vitest';
import { normalizeWhitespace, quoteMatchesText } from './evidence-gate.js';

describe('normalizeWhitespace', () => {
  it('collapses runs of whitespace to a single space', () => {
    expect(normalizeWhitespace('foo\n\n  bar\t\tbaz')).toBe('foo bar baz');
  });

  it('trims leading and trailing whitespace', () => {
    expect(normalizeWhitespace('  \n foo bar \n  ')).toBe('foo bar');
  });
});

describe('quoteMatchesText', () => {
  it('matches an exact substring', () => {
    expect(quoteMatchesText('loadConfig(a)', 'function f() { loadConfig(a); }')).toBe(true);
  });

  it('matches a whitespace-variant quote (different spacing/newlines)', () => {
    const quote = 'foo( a, b )';
    const text = 'function f() {\n  foo(   a,\n       b   )\n}';
    // Not an exact substring match, but equal once whitespace is normalized:
    // both collapse to "foo( a, b )".
    expect(quoteMatchesText(quote, text)).toBe(true);
  });

  it('does not match a quote that is not a substring of the text', () => {
    expect(quoteMatchesText('doesNotExist()', 'function f() { loadConfig(a); }')).toBe(false);
  });

  it('never matches an empty quote', () => {
    expect(quoteMatchesText('', 'anything at all')).toBe(false);
  });
});
