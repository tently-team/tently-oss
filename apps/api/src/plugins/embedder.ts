import type { Embedder } from '@repo/core';
import { buildEmbedder } from '@repo/llm';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type { Config } from '../config.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** Text→vector embedder, used by the decision-search route. Always present:
     * `buildEmbedder` returns a zero-vector `NoopEmbedder` when unkeyed, so the
     * app boots without OpenRouter credentials. */
    embedder: Embedder;
  }
}

/**
 * Wires the `@repo/llm` embedder onto the app. Unlike db/jobs this is never
 * null — without an API key `buildEmbedder` degrades to a NoopEmbedder — so the
 * search route can always embed a query (returning zero-similarity hits when the
 * embedder is a no-op). Tests inject a fake via `override`.
 */
export const embedderPlugin = fp(
  async (app: FastifyInstance, opts: { config: Config; override?: Embedder }) => {
    if (opts.override !== undefined) {
      app.decorate('embedder', opts.override);
      return;
    }
    const { embedder, configured } = buildEmbedder({
      env: process.env,
      metricsMaxEvents: 0,
    });
    if (!configured) {
      app.log.warn('OPENROUTER_API_KEY not set — decision search uses a no-op embedder.');
    }
    app.decorate('embedder', embedder);
  },
  { name: 'embedder' },
);
