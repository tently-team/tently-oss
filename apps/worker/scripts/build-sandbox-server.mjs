/**
 * Bundle the in-sandbox review server (`src/sandbox/server-main.ts`) into ONE
 * self-contained ESM file, `dist/sandbox-server.mjs`, which the E2B backend
 * uploads into each review sandbox.
 *
 * Everything is inlined (`@repo/core`, `@repo/codegraph/sdk`, zod) except the
 * CodeGraph native bundle, which the sandbox template installs at
 * `/opt/tently/node_modules` — next to where the server is written, so the
 * SDK's lazy `require` resolves it there.
 */
import { build } from 'esbuild';

await build({
  entryPoints: [new URL('../src/sandbox/server-main.ts', import.meta.url).pathname],
  outfile: new URL('../dist/sandbox-server.mjs', import.meta.url).pathname,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  // Both live in the sandbox template (`src/sandbox/template.ts`), pinned to
  // @repo/codegraph's versions: the engine's native bundle is ~292 MB, and the
  // TypeScript 7 compiler is a platform-specific native binary.
  external: ['@colbymchenry/codegraph', 'typescript-7'],
  // esbuild's ESM output has no `require`; the SDK loader builds its own via
  // `createRequire(import.meta.url)`, but bundled CJS deps may still reach for it.
  banner: {
    js: "import { createRequire as __tentlyCreateRequire } from 'node:module'; const require = __tentlyCreateRequire(import.meta.url);",
  },
  logLevel: 'warning',
});
