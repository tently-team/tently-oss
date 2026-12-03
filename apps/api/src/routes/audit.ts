import { auditEventSchema, auditSubjectTypeSchema } from '@repo/core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authorize } from '../auth/authorization.js';

/**
 * The workspace audit log (core's audit/schema.ts), newest first.
 *
 * The whole log (Settings → Activity) is for owners. One decision's history is
 * readable by any member, since the decision itself is.
 */

const errorSchema = z.object({ error: z.string() });

const auditQuerySchema = z.object({
  subjectType: auditSubjectTypeSchema.optional(),
  subjectId: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().max(500).optional(),
});

const auditPageSchema = z.object({
  events: z.array(auditEventSchema),
  nextCursor: z.string().nullable(),
});

export async function auditRoutes(app: FastifyInstance) {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/v1/audit',
    {
      schema: {
        tags: ['workspaces'],
        summary: "The workspace's activity log, newest first",
        querystring: auditQuerySchema,
        response: {
          200: auditPageSchema,
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const q = request.query;
      // A single decision's history is part of reading the decision.
      const oneDecision = q.subjectType === 'decision' && q.subjectId !== undefined;
      const auth = await authorize(app, request, oneDecision ? 'viewer' : 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const audit = app.repositories?.audit;
      if (!audit) return reply.code(503).send({ error: 'Database is not configured.' });
      const page = await audit.list(auth.orgId, {
        subjectType: q.subjectType,
        subjectId: q.subjectId,
        limit: q.limit,
        cursor: q.cursor ?? null,
      });
      return reply.code(200).send(page);
    },
  );
}
