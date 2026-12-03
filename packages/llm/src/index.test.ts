import { describe, expect, it } from 'vitest';
import { PACKAGE_NAME } from './index.js';

describe('@repo/llm', () => {
  it('exposes its package name', () => {
    expect(PACKAGE_NAME).toBe('@repo/llm');
  });
});
