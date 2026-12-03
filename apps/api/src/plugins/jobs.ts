import type { JobQueue } from '@repo/core';
import { PgBossJobQueue } from '@repo/db';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type { Config } from '../config.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** Producer-side job queue, present only when DATABASE_URL is configured. */
    jobs: JobQueue | null;
  }
}

/**
 * Wires a pg-boss producer onto the app so routes can enqueue background work.
 * The API only produces jobs — the worker consumes them. When DATABASE_URL is
 * absent, `jobs` is null and enqueue routes report a clear 503.
 */
export const jobsPlugin = fp(
  async (app: FastifyInstance, opts: { config: Config; override?: JobQueue | null }) => {
    if (opts.override !== undefined) {
      app.decorate('jobs', opts.override);
      return;
    }

    if (!opts.config.DATABASE_URL) {
      app.decorate('jobs', null);
      app.log.warn('DATABASE_URL not set — job enqueue routes will return 503.');
      return;
    }

    const queue = new PgBossJobQueue({ connectionString: opts.config.DATABASE_URL });
    await queue.start();
    app.decorate('jobs', queue);

    app.addHook('onClose', async () => {
      await queue.stop();
    });
  },
  { name: 'jobs' },
);
