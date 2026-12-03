import { defineConfig } from 'vitest/config';

/** Default run: pure unit tests in src/. The integration suite under test/ is
 * run explicitly via test:integration (needs a live Postgres for pg-boss). */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['**/dist/**', '**/node_modules/**'],
  },
});
