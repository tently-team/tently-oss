import { indexProgressSchema } from '@repo/core';
import { INDEX_STATUS_CHANNEL } from '@repo/db';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import pg from 'pg';
import { z } from 'zod';
import { authorize } from '../auth/authorization.js';
import { type Config, allowedOrigins } from '../config.js';

/**
 * Real-time repo index-status stream for the dashboard — the server-push
 * replacement for the old 4s polling of `GET /v1/repos`.
 *
 * Transport is Server-Sent Events (`text/event-stream`). Each connection opens
 * its OWN dedicated `pg` Client running `LISTEN index_status` and forwards every
 * notification whose `orgId` matches the caller's session org as an SSE frame:
 *
 *   event: index-status
 *   data: {"repoId":"…","status":"PENDING|INDEXING|READY|FAILED","error":null,"lastIndexedSha":null}
 *
 * The notification channel is pub/sub, not tenant-scoped SQL, so filtering by
 * `orgId` happens in application code here (the payload carries it) — no RLS is
 * involved. The dedicated Client is unlisten'd and closed when the client
 * disconnects, and a heartbeat comment is sent every ~25s so proxies keep the
 * connection open.
 *
 * The response is hijacked (`reply.hijack()`) so Fastify never tries to
 * serialize a body or apply a send timeout to the long-lived stream. Because
 * hijacking bypasses the `@fastify/cors` reply hooks, the CORS headers the
 * credentialed cross-origin `EventSource` needs are written directly onto the
 * raw response below.
 */

const errorSchema = z.object({ error: z.string() });

const HEARTBEAT_MS = 25_000;

/** JSON we broadcast on the channel (mirrors `indexStatusNotifyPayload` in @repo/db). */
const notifySchema = z.object({
  orgId: z.string(),
  repoId: z.string(),
  status: z.enum(['PENDING', 'INDEXING', 'READY', 'FAILED', 'DISCONNECTED']),
  error: z.string().nullable().optional(),
  lastIndexedSha: z.string().nullable().optional(),
  progress: indexProgressSchema.nullable().optional(),
});

/**
 * CORS headers for the hijacked SSE response. `EventSource` with `withCredentials`
 * requires the exact origin to be reflected (never `*`) plus
 * `Access-Control-Allow-Credentials`. Mirrors the allow-list the `securityPlugin`
 * CORS layer enforces for the cookie-authed dashboard routes.
 */
function corsHeaders(request: FastifyRequest, config: Config): Record<string, string> {
  const origin = request.headers.origin;
  const headers: Record<string, string> = { Vary: 'Origin' };
  if (typeof origin === 'string' && allowedOrigins(config).includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
  }
  return headers;
}

export async function eventsRoutes(app: FastifyInstance, opts: { config: Config }) {
  const { config } = opts;
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // A hijacked response is invisible to Fastify's close, which would otherwise
  // wait on every open stream until Docker force-kills the container.
  const openStreams = new Set<() => Promise<void>>();
  app.addHook('preClose', async () => {
    await Promise.all([...openStreams].map((end) => end()));
  });

  typed.get(
    '/v1/repos/events',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Server-Sent Events stream of repo index-status changes (org-scoped)',
        description:
          'Long-lived `text/event-stream`. Emits `event: index-status` frames whose ' +
          '`data` is `{repoId,status,error,lastIndexedSha}` for the caller’s org, plus a ' +
          'heartbeat comment every ~25s. Consume with a credentialed `EventSource`.',
        response: { 401: errorSchema, 403: errorSchema, 503: errorSchema },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      // Membership-gated (viewer floor), re-derived per connection — a removed
      // member can't keep streaming workspace data.
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!config.DATABASE_URL) {
        return reply.code(503).send({ error: 'Database is not configured.' });
      }
      const { orgId } = auth;

      // Take over the socket: Fastify no longer manages this reply, so the
      // stream is not serialized and no send timeout applies.
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        // Defeat proxy/response buffering (nginx) so frames flush immediately.
        'X-Accel-Buffering': 'no',
        ...corsHeaders(request, config),
      });
      // Open the stream immediately with a comment so the client's `onopen` fires.
      raw.write(':\n\n');

      // Dedicated single connection for LISTEN — never the RLS app pool, so a
      // long-lived listener can't starve request-serving connections. It must be
      // a session-mode/direct connection: a transaction-mode pooler hands each
      // statement a different backend, so the LISTEN registers on a connection
      // that never receives the NOTIFY.
      const client = new pg.Client({
        connectionString: config.DATABASE_URL_SESSION ?? config.DATABASE_URL,
      });

      let closed = false;

      const heartbeat = setInterval(() => {
        if (!raw.writableEnded) raw.write(': keep-alive\n\n');
      }, HEARTBEAT_MS);

      const cleanup = async () => {
        if (closed) return;
        closed = true;
        openStreams.delete(cleanup);
        clearInterval(heartbeat);
        try {
          // `client.end()` tears the connection down (implicitly unlistening);
          // guarded so a half-open client can't throw past cleanup.
          await client.end();
        } catch {
          // best-effort
        }
        if (!raw.writableEnded) raw.end();
      };
      openStreams.add(cleanup);

      // End cleanly on client disconnect or a socket error; the browser
      // EventSource will auto-reconnect and re-establish the stream.
      request.raw.on('close', cleanup);
      raw.on('error', cleanup);
      // A dropped DB connection ends the stream cleanly (client reconnects).
      client.on('error', (err) => {
        request.log.error({ err }, 'events: LISTEN connection error');
        void cleanup();
      });

      client.on('notification', (msg) => {
        const parsed = notifySchema.safeParse(safeJsonParse(msg.payload ?? ''));
        if (!parsed.success) return;
        const data = parsed.data;
        if (data.orgId !== orgId) return; // org scope: only this caller's events
        if (raw.writableEnded) return;
        // No `error`: it is the raw failure (GitHub, Prisma, provider text) kept
        // for the admin console, and every workspace member gets this stream.
        const frame = JSON.stringify({
          repoId: data.repoId,
          status: data.status,
          lastIndexedSha: data.lastIndexedSha ?? null,
          progress: data.progress ?? null,
        });
        raw.write(`event: index-status\ndata: ${frame}\n\n`);
      });

      try {
        await client.connect();
        // Channel is a trusted internal constant (not user input); quoted so it
        // matches the lower-cased identifier `pg_notify` publishes on.
        await client.query(`LISTEN "${INDEX_STATUS_CHANNEL}"`);
      } catch (err) {
        request.log.error({ err }, 'events: failed to LISTEN on index_status');
        await cleanup();
      }
    },
  );
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
