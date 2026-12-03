import { describe, expect, it } from 'vitest';
import { resolveIndexConcurrency } from './deps.js';

describe('resolveIndexConcurrency', () => {
  it('defaults to 2, takes INDEX_CONCURRENCY, and caps it at 4', () => {
    expect(resolveIndexConcurrency({})).toBe(2);
    expect(resolveIndexConcurrency({ INDEX_CONCURRENCY: '1' })).toBe(1);
    expect(resolveIndexConcurrency({ INDEX_CONCURRENCY: ' 3 ' })).toBe(3);
    expect(resolveIndexConcurrency({ INDEX_CONCURRENCY: '12' })).toBe(4);
    for (const bad of ['0', '-1', '1.5', 'many', '']) {
      expect(resolveIndexConcurrency({ INDEX_CONCURRENCY: bad })).toBe(2);
    }
  });
});
