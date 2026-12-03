import { defineConfig } from 'vitest/config';

/**
 * Default `vitest run` covers only the pure unit tests in `src/`. The
 * integration suite under `test/` requires a live Postgres and is run
 * explicitly via `test:integration` (which loads DATABASE_URL). This keeps the
 * CI unit lane free of infra while the acceptance test still runs on demand and
 * in the CI job that provisions the Postgres service container.
 */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['**/dist/**', '**/node_modules/**'],
  },
});
