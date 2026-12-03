import {
  keyLastFour,
  orgLlmKeyStatusSchema,
  setOrgLlmKeyBodySchema,
  toOrgLlmKeyStatus,
} from '@repo/core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authorize } from '../auth/authorization.js';
import { recordAudit } from '../lib/audit.js';
import type { LlmKeyValidator } from '../lib/openrouter-key.js';

/**
 * Bring-your-own-key management — the workspace's own OpenRouter API key.
 *
 * When set, every chat-model call made for the workspace (reviews, indexing,
 * mentions, decision extraction, doc import) bills this key instead of the
 * platform's. The key is validated live, encrypted (AES-256-GCM, `app.secretCipher`)
 * and stored; it is never returned — reads expose only `lastFour`.
 *
 * Auth mirrors `keys.ts`: no session → 401, non-member → 403. Reading requires
 * membership (viewer); setting/removing it requires owner. Without
 * `LLM_KEY_ENCRYPTION_KEY` the whole surface answers 503.
 *
 * Changes reach running model factories within the resolver cache TTL (60s).
 */

const errorSchema = z.object({ error: z.string() });

const BYOK_UNAVAILABLE = 'BYOK is not configured on this server.';

export async function llmKeyRoutes(app: FastifyInstance, opts: { validateKey: LlmKeyValidator }) {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/v1/workspaces/active/llm-key',
    {
      schema: {
        tags: ['workspaces'],
        summary: "The workspace's model API key status (no secret)",
        response: {
          200: orgLlmKeyStatusSchema,
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      if (!app.secretCipher) return reply.code(503).send({ error: BYOK_UNAVAILABLE });

      const key = await app.repositories.llmKeys.get(auth.orgId);
      return reply.code(200).send(toOrgLlmKeyStatus(key));
    },
  );

  typed.put(
    '/v1/workspaces/active/llm-key',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Set or replace the workspace OpenRouter API key (validated, encrypted)',
        body: setOrgLlmKeyBodySchema,
        response: {
          200: orgLlmKeyStatusSchema,
          400: errorSchema,
          401: errorSchema,
          403: errorSchema,
          502: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const cipher = app.secretCipher;
      if (!cipher) return reply.code(503).send({ error: BYOK_UNAVAILABLE });

      const { apiKey } = request.body;
      const check = await opts.validateKey(apiKey);
      if (!check.ok) {
        // Never log or echo the key itself.
        request.log.info({ orgId: auth.orgId, reason: check.reason }, 'llm key rejected');
        return check.reason === 'invalid'
          ? reply.code(400).send({ error: 'OpenRouter rejected this API key.' })
          : reply
              .code(502)
              .send({ error: 'Could not reach OpenRouter to verify the key. Try again.' });
      }

      const saved = await app.repositories.llmKeys.upsert({
        orgId: auth.orgId,
        provider: 'openrouter',
        encryptedKey: cipher.encrypt(apiKey),
        keyLastFour: keyLastFour(apiKey),
        createdByGithubUserId: auth.githubUserId,
      });
      request.log.info({ orgId: auth.orgId }, 'llm key set');
      // Never the key itself: only that it changed, and its last four.
      await recordAudit(app, request, auth, {
        action: 'workspace.llm_key_changed',
        subjectType: 'workspace',
        subjectLabel: `OpenRouter key …${saved.keyLastFour}`,
        data: { change: 'set' },
      });
      return reply.code(200).send(toOrgLlmKeyStatus(saved));
    },
  );

  typed.delete(
    '/v1/workspaces/active/llm-key',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Remove the workspace API key (fall back to the platform key)',
        response: {
          204: z.null(),
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      if (!app.secretCipher) return reply.code(503).send({ error: BYOK_UNAVAILABLE });

      await app.repositories.llmKeys.remove(auth.orgId);
      request.log.info({ orgId: auth.orgId }, 'llm key removed');
      await recordAudit(app, request, auth, {
        action: 'workspace.llm_key_changed',
        subjectType: 'workspace',
        subjectLabel: 'Back to Tently’s key',
        data: { change: 'removed' },
      });
      return reply.code(204).send();
    },
  );
}
