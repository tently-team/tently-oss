import { describe, expect, it } from 'vitest';
import { APP_NAME } from './index.js';

describe('@repo/worker', () => {
  it('exposes its app name', () => {
    expect(APP_NAME).toBe('@repo/worker');
  });
});
