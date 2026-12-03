import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';

/**
 * A zod-validated example route. It exists to prove the zod-first contract
 * end-to-end: the request body is validated, the response is typed, and both
 * show up in the generated OpenAPI spec. Real /v1 resources follow this shape.
 */
const echoBodySchema = z.object({
  message: z.string().min(1).max(280).describe('Text to echo back.'),
  shout: z.boolean().default(false).describe('Uppercase the echoed message.'),
});

const echoResponseSchema = z.object({
  echoed: z.string(),
  length: z.number().int(),
});

export async function exampleRoutes(app: FastifyInstance) {
  app.withTypeProvider<ZodTypeProvider>().post(
    '/v1/echo',
    {
      schema: {
        tags: ['example'],
        summary: 'Echo a message back (zod-validated)',
        body: echoBodySchema,
        response: { 200: echoResponseSchema },
      },
    },
    async (request) => {
      const { message, shout } = request.body;
      const echoed = shout ? message.toUpperCase() : message;
      return { echoed, length: echoed.length };
    },
  );
}
