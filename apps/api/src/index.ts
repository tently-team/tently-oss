/**
 * @repo/api — public REST API + GitHub webhook receiver.
 *
 * Library surface: `buildApp` constructs the Fastify instance (used by tests
 * and `server.ts`). The process entrypoint is `server.ts`.
 */
export { buildApp, type BuildAppOptions } from './app.js';
export { loadConfig, type Config } from './config.js';
