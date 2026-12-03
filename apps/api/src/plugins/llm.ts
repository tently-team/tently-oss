import { type SecretCipher, createOrgApiKeyResolver } from '@repo/core';
import { createSecretCipher } from '@repo/db';
import { type GetModel, buildLlmRouter } from '@repo/llm';
import { reportLlmKeyFailover } from '@repo/observability';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type { Config } from '../config.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** Cost-tracking model factory, used by the doc-import extraction route.
     * Always present: `buildLlmRouter` returns a no-op model when unkeyed, so the
     * app boots without OpenRouter credentials (import then extracts nothing). */
    getModel: GetModel;
    /** Encrypts/decrypts workspace BYOK keys; null when `LLM_KEY_ENCRYPTION_KEY`
     * is unset (the BYOK routes then answer 503). */
    secretCipher: SecretCipher | null;
  }
}

/**
 * Wires the `@repo/llm` model factory onto the app. Like the embedder this is
 * never null — without an API key `buildLlmRouter` degrades to a no-op model, so
 * `POST /v1/decisions/import` returns no candidates rather than failing.
 *
 * Bring-your-own-key: when `LLM_KEY_ENCRYPTION_KEY` is set (→ `secretCipher`) and
 * the DB is configured, the factory resolves each org's stored key at call time,
 * so doc import for a BYOK workspace bills that workspace's key.
 *
 * Tests inject a fake model factory via `override` and a cipher via `cipher`.
 */
export const llmPlugin = fp(
  async (
    app: FastifyInstance,
    opts: { config: Config; override?: GetModel; cipher?: SecretCipher | null },
  ) => {
    // Throws on a malformed key so a misconfigured deploy fails at boot.
    const cipher =
      opts.cipher !== undefined
        ? opts.cipher
        : createSecretCipher(opts.config.LLM_KEY_ENCRYPTION_KEY);
    app.decorate('secretCipher', cipher);

    if (opts.override !== undefined) {
      app.decorate('getModel', opts.override);
      return;
    }

    const repositories = app.repositories;
    const { getModel, platformConfigured, failoverConfigured } = buildLlmRouter({
      env: process.env,
      // Long-lived process: keep no full prompts in memory.
      metricsMaxEvents: 0,
      // Our key failed and a call moved to OPENROUTER_API_KEY_FALLBACK.
      onKeyFailover: (event) => {
        app.log.warn(
          { reason: event.reason, status: event.status, model: event.model },
          'platform LLM key failed, using the backup key',
        );
        reportLlmKeyFailover(event);
      },
      ...(cipher && repositories
        ? {
            resolveOrgApiKey: createOrgApiKeyResolver({
              repository: repositories.llmKeys,
              cipher,
              onError: (err, orgId) =>
                app.log.warn({ err, orgId }, 'stored LLM key could not be decrypted'),
            }),
          }
        : {}),
    });
    if (platformConfigured && !failoverConfigured) {
      app.log.info('OPENROUTER_API_KEY_FALLBACK not set — no backup key if ours fails.');
    }
    if (!platformConfigured) {
      app.log.warn(
        'OPENROUTER_API_KEY not set — doc import uses a no-op model unless the workspace has its own key.',
      );
    }
    app.decorate('getModel', getModel);
  },
  { name: 'llm', dependencies: ['db'] },
);
