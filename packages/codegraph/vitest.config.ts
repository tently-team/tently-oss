import { defineConfig } from 'vitest/config';

/** Pure unit tests in src/ (the SDK engine over a fake loader, the TS resolver,
 * the union). */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['**/dist/**', '**/node_modules/**'],
    // The resolver tests spin up a real TypeScript program (ts-morph/tsc), which
    // is CPU-heavy and can exceed vitest's 5s default on a cold/slow CI runner —
    // the source of an intermittent "Test timed out in 5000ms". Give them room.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
