import { LLM_REFUSED_MESSAGE, ORG_KEY_FAILURE_MESSAGE, classifyFailure } from '@repo/core';
import { type CaptureContext, captureError } from '@repo/observability';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
} from 'fastify-type-provider-zod';
import type { Config } from '../config.js';

/**
 * Global error handler. Full detail is always logged server-side; what reaches
 * the client depends on the class of error and on `NODE_ENV`:
 *
 * - **Request validation** (zod) → `400` with per-field issues. Field paths and
 *   messages are safe to expose and are the same in dev and prod — a 500 here
 *   would be wrong (the client sent a bad request).
 * - **Upstream SDK errors** (the AI SDK) → `502` with copy. They carry their
 *   provider's own `statusCode` and message ("Insufficient credits"): a 4xx
 *   there is about *our* request to them, so it is never passed through as the
 *   caller's. Reported to Sentry.
 * - **Client errors (4xx)** thrown downstream (e.g. rate-limit `429`) keep their
 *   status and message; a 4xx is by definition about the caller's request, not
 *   an internal leak. The rate limiter has already set `Retry-After` on the
 *   reply before throwing, so it survives.
 * - **Server errors (5xx)** → in production a generic message with no stack or
 *   internal string; in dev the message + stack, to keep debugging fast. Every
 *   5xx is also reported to Sentry (a no-op without `SENTRY_DSN`); 4xx are not.
 */
export function buildErrorHandler(
  config: Config,
  report: (err: unknown, context: CaptureContext) => void = captureError,
) {
  const isProd = config.NODE_ENV === 'production';
  const reportServerError = (error: FastifyError, request: FastifyRequest) =>
    report(error, {
      tags: { route: request.routeOptions.url ?? 'unknown', method: request.method },
    });

  return function errorHandler(
    error: FastifyError,
    request: FastifyRequest,
    reply: FastifyReply,
  ): FastifyReply {
    // zod request-validation failure — always a 400 with field detail.
    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.code(400).send({
        error: 'Bad Request',
        message: 'Request validation failed.',
        issues: error.validation.map((v) => ({
          path: v.instancePath,
          message: v.params.issue.message,
        })),
      });
    }

    // A response we produced didn't match its own schema — a server bug (500).
    if (isResponseSerializationError(error)) {
      request.log.error({ err: error }, 'response serialization error');
      reportServerError(error, request);
      return reply.code(500).send(genericServerError(isProd, error));
    }

    const upstream = upstreamService(error);
    if (upstream === 'ai') {
      // Whose problem it is: the workspace's own key (theirs to fix, not ours to
      // be alerted about), a moderation refusal, or our provider.
      const { kind } = classifyFailure(error);
      if (kind === 'llm_org_key') {
        request.log.warn({ err: error }, 'workspace model key failed');
        return reply.code(400).send({ error: 'Bad Request', message: ORG_KEY_FAILURE_MESSAGE });
      }
      if (kind === 'llm_refused') {
        request.log.warn({ err: error }, 'model provider refused the content');
        return reply
          .code(422)
          .send({ error: 'Unprocessable Entity', message: LLM_REFUSED_MESSAGE });
      }
    }
    if (upstream) {
      request.log.error({ err: error, upstream }, 'upstream service error');
      reportServerError(error, request);
      return reply.code(502).send({ error: 'Bad Gateway', message: UPSTREAM_MESSAGES[upstream] });
    }

    const status = error.statusCode ?? 500;

    if (status >= 500) {
      request.log.error({ err: error }, 'unhandled server error');
      reportServerError(error, request);
      return reply.code(status).send(genericServerError(isProd, error));
    }

    // 4xx: safe to surface the message (it describes the caller's own request).
    request.log.warn({ err: error, statusCode: status }, 'request error');
    return reply.code(status).send({
      error: error.name || 'Error',
      message: error.message,
    });
  };
}

function genericServerError(isProd: boolean, error: FastifyError) {
  if (isProd) {
    // Never leak a stack trace or internal error string in production.
    return { error: 'Internal Server Error', message: 'An unexpected error occurred.' };
  }
  return { error: 'Internal Server Error', message: error.message, stack: error.stack };
}

type Upstream = 'ai';

const UPSTREAM_MESSAGES: Record<Upstream, string> = {
  ai: "Tently's AI provider is unavailable right now. Try again in a few minutes.",
};

/** Which upstream SDK threw `error`, if any: the AI SDK (`AI_…`). */
function upstreamService(error: FastifyError): Upstream | null {
  if (typeof error.name === 'string' && error.name.startsWith('AI_')) return 'ai';
  return null;
}
