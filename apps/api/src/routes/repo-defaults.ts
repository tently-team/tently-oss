import { repoDefaultsSchema } from '@repo/core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authorize } from '../auth/authorization.js';
import { recordAudit } from '../lib/audit.js';

/**
 * The workspace's defaults for new repositories (core's `repoDefaultsSchema`):
 * review trigger, check and branch modes, dependency PRs, the PR history a first
 * index mines, and whether a repo granted on GitHub later starts on.
 *
 * Copied onto a repo when it is registered — changing them never touches an
 * existing repo; the dashboard's "Apply to all" does that through
 * `PATCH /v1/repos/settings`. Reading requires membership (viewer); saving
 * requires owner.
 */

const errorSchema = z.object({ error: z.string() });

const repoDefaultsResponseSchema = z.object({
  defaults: repoDefaultsSchema,
  /** False until the workspace saves its own: these are the built-in defaults. */
  saved: z.boolean(),
});

const UNAVAILABLE = 'Database is not configured.';

export async function repoDefaultsRoutes(app: FastifyInstance) {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/v1/workspaces/active/repo-defaults',
    {
      schema: {
        tags: ['workspaces'],
        summary: "The workspace's defaults for new repositories",
        response: {
          200: repoDefaultsResponseSchema,
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const store = app.repositories?.repoDefaults;
      if (!store) return reply.code(503).send({ error: UNAVAILABLE });
      return reply.code(200).send(await store.get(auth.orgId));
    },
  );

  typed.put(
    '/v1/workspaces/active/repo-defaults',
    {
      schema: {
        tags: ['workspaces'],
        summary: "Save the workspace's defaults for new repositories",
        body: repoDefaultsSchema,
        response: {
          200: repoDefaultsResponseSchema,
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const store = app.repositories?.repoDefaults;
      if (!store) return reply.code(503).send({ error: UNAVAILABLE });
      const defaults = await store.put(auth.orgId, request.body);
      request.log.info({ orgId: auth.orgId }, 'repo defaults saved');
      await recordAudit(app, request, auth, {
        action: 'workspace.defaults_changed',
        subjectType: 'workspace',
        data: {
          reviewTriggerMode: defaults.reviewTriggerMode,
          newRepoEnabled: defaults.newRepoEnabled,
        },
      });
      return reply.code(200).send({ defaults, saved: true });
    },
  );
}
