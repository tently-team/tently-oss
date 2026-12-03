import swagger from '@fastify/swagger';
import scalar from '@scalar/fastify-api-reference';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';

/**
 * OpenAPI generation. The zod schemas attached to each route ARE the spec — the
 * transform below turns them into JSON Schema, so docs can never drift from the
 * validation. The spec is served at /openapi.json and a Scalar reference UI at
 * /docs.
 */
export const openapiPlugin = fp(
  async (app: FastifyInstance) => {
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'Tently API',
          description: 'The institutional memory layer for codebases in the agent era.',
          version: '0.1.0',
        },
        servers: [{ url: '/', description: 'current host' }],
      },
      transform: jsonSchemaTransform,
    });

    await app.register(scalar, { routePrefix: '/docs' });

    // Serve the raw spec for the MCP client / codegen consumers.
    app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
  },
  { name: 'openapi' },
);
