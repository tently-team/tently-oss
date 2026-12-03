import { defineConfig } from 'vitest/config';

/** Integration suite: requires a live Postgres with migrations applied. */
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['**/dist/**', '**/node_modules/**'],
    // Isolation tests share a marker-scoped dataset; run the file serially.
    fileParallelism: false,
    hookTimeout: 20_000,
    testTimeout: 20_000,
  },
});
