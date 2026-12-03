import type { EmailSender, Embedder, JobQueue, SecretCipher } from '@repo/core';
import type { GitHubApp } from '@repo/github';
import type { GetModel } from '@repo/llm';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  type ZodTypeProvider,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { type Config, loadConfig } from './config.js';
import { buildErrorHandler } from './lib/error-handler.js';
import { buildLoggerOptions } from './lib/logger.js';
import { type LlmKeyValidator, createOpenRouterKeyValidator } from './lib/openrouter-key.js';
import { type Repositories, dbPlugin } from './plugins/db.js';
import { emailPlugin } from './plugins/email.js';
import { embedderPlugin } from './plugins/embedder.js';
import { githubPlugin } from './plugins/github.js';
import { jobsPlugin } from './plugins/jobs.js';
import { llmPlugin } from './plugins/llm.js';
import { openapiPlugin } from './plugins/openapi.js';
import { securityPlugin } from './plugins/security.js';
import { sessionPlugin } from './plugins/session.js';
import { auditRoutes } from './routes/audit.js';
import { authRoutes } from './routes/auth.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { decisionsRoutes } from './routes/decisions.js';
import { eventsRoutes } from './routes/events.js';
import { exampleRoutes } from './routes/example.js';
import { healthRoutes } from './routes/health.js';
import { jobsRoutes } from './routes/jobs.js';
import { keysRoutes } from './routes/keys.js';
import { llmKeyRoutes } from './routes/llm-key.js';
import { repoDefaultsRoutes } from './routes/repo-defaults.js';
import { usageRoutes } from './routes/usage.js';
import { webhooksRoutes } from './routes/webhooks.js';
import { workspaceRoutes } from './routes/workspaces.js';

/**
 * Test seam: fakes injected in place of the Postgres/pg-boss/LLM-backed
 * dependencies so `app.inject` tests run with no infra. Any field left
 * undefined falls back to the config-driven default.
 */
export interface BuildAppDeps {
  jobs?: JobQueue | null;
  repositories?: Repositories | null;
  embedder?: Embedder;
  getModel?: GetModel;
  email?: EmailSender;
  githubApp?: GitHubApp | null;
  /** BYOK encryption; `null` simulates an unset `LLM_KEY_ENCRYPTION_KEY`. */
  secretCipher?: SecretCipher | null;
  /** Live OpenRouter key check used by `PUT /v1/workspaces/active/llm-key`. */
  validateLlmKey?: LlmKeyValidator;
}

export interface BuildAppOptions {
  config?: Config;
  deps?: BuildAppDeps;
}

/**
 * Builds the Fastify instance without listening — the seam the test suite uses
 * with `app.inject`. `server.ts` is the only place that calls `.listen`.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const config = options.config ?? loadConfig();
  const deps = options.deps ?? {};

  const app = Fastify({
    trustProxy: config.API_TRUST_PROXY_HOPS || false,
    // Pretty, colorized logs in dev; structured JSON in prod; off under test.
    logger: buildLoggerOptions(config),
    // Conservative global body cap; oversized requests are rejected with 413
    // before a handler runs. The webhook and search routes set their own caps.
    bodyLimit: config.BODY_LIMIT_BYTES,
  }).withTypeProvider<ZodTypeProvider>();

  // zod is the validator and serializer for every route with a schema.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Log full detail server-side; return a generic 5xx in production. Zod
  // validation errors are surfaced as 400s with field info.
  app.setErrorHandler(buildErrorHandler(config));

  // OpenAPI must register before routes so it captures their schemas.
  await app.register(openapiPlugin);
  // Session/cookie must precede security: the rate-limit key generator and the
  // CSRF Origin check both read the session cookie.
  await app.register(sessionPlugin, { config });
  // helmet + CORS + rate-limit + CSRF, applied globally, before the routes.
  await app.register(securityPlugin, { config });
  await app.register(dbPlugin, { config, override: deps.repositories });
  await app.register(jobsPlugin, { config, override: deps.jobs });
  await app.register(embedderPlugin, { config, override: deps.embedder });
  await app.register(llmPlugin, {
    config,
    override: deps.getModel,
    cipher: deps.secretCipher,
  });
  await app.register(emailPlugin, { config, override: deps.email });
  await app.register(githubPlugin, { config, override: deps.githubApp });

  await app.register(healthRoutes);
  await app.register(exampleRoutes);
  await app.register(authRoutes, { config });
  await app.register(jobsRoutes);
  await app.register(webhooksRoutes, { config });
  await app.register(decisionsRoutes, { config });
  await app.register(dashboardRoutes, { config });
  await app.register(workspaceRoutes, { config });
  await app.register(keysRoutes);
  await app.register(llmKeyRoutes, {
    validateKey: deps.validateLlmKey ?? createOpenRouterKeyValidator(),
  });
  await app.register(repoDefaultsRoutes);
  await app.register(auditRoutes);
  await app.register(usageRoutes, { config });
  await app.register(eventsRoutes, { config });

  return app;
}
