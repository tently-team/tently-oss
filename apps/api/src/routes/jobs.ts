import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';

/**
 * Demo enqueue endpoint. Proves the API can put work on the shared pg-boss
 * queue that the worker consumes — the producer half of the Phase 0 acceptance
 * criterion ("enqueue from api, observe execution + retry-on-throw in worker").
 * Real webhook-driven enqueue replaces this in Phase 1.
 */
const enqueueBodySchema = z.object({
  message: z.string().min(1).max(500),
});

const enqueueResponseSchema = z.object({
  jobId: z.string().nullable(),
  queue: z.string(),
});

export async function jobsRoutes(app: FastifyInstance) {
  app.withTypeProvider<ZodTypeProvider>().post(
    '/v1/jobs/echo',
    {
      schema: {
        tags: ['jobs'],
        summary: 'Enqueue a demo echo job',
        body: enqueueBodySchema,
        response: {
          202: enqueueResponseSchema,
          503: z.object({ error: z.string() }),
        },
      },
    },
    async (request, reply) => {
      if (!app.jobs) {
        return reply.code(503).send({ error: 'Job queue is not configured.' });
      }
      const jobId = await app.jobs.enqueue('demo.echo', { message: request.body.message });
      return reply.code(202).send({ jobId, queue: 'demo.echo' });
    },
  );
}
