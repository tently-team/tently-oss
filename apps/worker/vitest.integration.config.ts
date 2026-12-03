import { defineConfig } from 'vitest/config';

/** Integration suite: needs a live Postgres for pg-boss. */
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['**/dist/**', '**/node_modules/**'],
    fileParallelism: false,
    hookTimeout: 30_000,
    testTimeout: 30_000,
  },
});
