import {
  usagePrListQuerySchema,
  usagePrListSchema,
  usageSummaryQuerySchema,
  usageSummarySchema,
  usageWindows,
} from '@repo/core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authorize } from '../auth/authorization.js';
import type { Config } from '../config.js';

/**
 * Review usage for the active workspace — the dashboard's Usage page.
 *
 * `GET /v1/usage` is the page in one round trip: headline totals for the window
 * and the one before it (for deltas), a zero-filled daily series and a per-repo
 * breakdown; `repoId` narrows all of it to one repository. `GET /v1/usage/prs`
 * is the keyset-paginated PR table. Any member may read (viewer floor).
 *
 * Dollar figures are what reviews cost, all-in (model calls + review sandbox),
 * and follow `USAGE_COST_VISIBILITY`: `all` (default) shows them to every
 * workspace; `none` nulls every cost field server-side, so the numbers never
 * reach the browser.
 */

const errorSchema = z.object({ error: z.string() });

export async function usageRoutes(app: FastifyInstance, opts: { config: Config }) {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  const includeCost = opts.config.USAGE_COST_VISIBILITY === 'all';

  typed.get(
    '/v1/usage',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Review usage for the active workspace over a 7/30/90-day window',
        querystring: usageSummaryQuerySchema,
        response: { 200: usageSummarySchema, 401: errorSchema, 403: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const { usage } = app.repositories;
      const { orgId } = auth;

      const { days, repoId } = request.query;
      const windows = usageWindows(days);
      const current = { ...windows.current, repoId };
      const previous = { ...windows.previous, repoId };
      const q = { includeCost };
      // Independent org-scoped reads: run them concurrently (each is one
      // index-bounded query; see packages/db usage bench). A repo-scoped page has
      // no per-repo table to fill.
      const [currentTotals, previousTotals, daily, byRepo] = await Promise.all([
        usage.totals(orgId, current, q),
        usage.totals(orgId, previous, q),
        usage.daily(orgId, current, q),
        repoId ? Promise.resolve([]) : usage.byRepo(orgId, current, q),
      ]);
      return reply.code(200).send({
        windowDays: days,
        repoId: repoId ?? null,
        from: current.from,
        to: current.to,
        costVisible: includeCost,
        current: currentTotals,
        previous: previousTotals,
        daily,
        byRepo,
      });
    },
  );

  typed.get(
    '/v1/usage/prs',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'PRs reviewed in the window, most recently reviewed first (keyset-paginated)',
        querystring: usagePrListQuerySchema,
        response: { 200: usagePrListSchema, 401: errorSchema, 403: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });

      const { days, repoId, cursor, limit } = request.query;
      const { current } = usageWindows(days);
      const page = await app.repositories.usage.listPrs(
        auth.orgId,
        { ...current, repoId },
        { cursor, limit },
        { includeCost },
      );
      return reply.code(200).send(page);
    },
  );
}
