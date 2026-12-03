import {
  type DecisionSearchQuery,
  decisionEnforcementSchema,
  decisionScopeSchema,
  decisionStatusSchema,
  decisionTierSchema,
} from '@repo/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Config } from '../config.js';
import { hashApiKey } from '../lib/api-key.js';

/**
 * Decision search — the endpoint the public MCP client (`@tently/mcp`, github.com/tently-team/tently-mcp) calls at write
 * time to surface relevant institutional memory to the coding agent.
 *
 * Auth is an org-scoped API key over `Authorization: Bearer <key>`. The raw key
 * is never stored; we SHA-256 it and look the hash up, which yields the owning
 * org and thus the request's tenant scope. The query text is embedded via the
 * `@repo/llm` embedder and handed to the org-scoped `DecisionRepository.search`.
 */

/** A GitHub `owner/name` slug. */
const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const searchBodySchema = z.object({
  query: z.string().min(1).max(4000),
  /**
   * Optional repo scope (UUID). The PR reviewer scopes to a single repo by
   * passing it. Takes precedence over `repos`.
   */
  repoId: z.string().uuid().optional(),
  /**
   * Optional repo scope as candidate GitHub `owner/name` slugs, in preference
   * order — what the MCP client can see (its checkout's `origin`, then
   * `upstream`), since it never learns repo UUIDs. The first one connected to
   * the key's org wins: that covers a contributor's fork (origin unconnected,
   * upstream connected) and a team's fork of an open-source project (origin
   * connected, upstream not). When none is connected, or a value isn't a slug,
   * the search runs org-wide rather than failing: a bad value is a client-side
   * config mistake, and the agent should still get answers.
   */
  repos: z.array(z.string().max(200)).max(5).optional(),
  /** Changed/relevant file paths to bias retrieval toward the edited area. */
  paths: z.array(z.string().min(1)).optional(),
  /** Max hits to return (the MCP client forwards this). */
  limit: z.number().int().min(1).max(100).optional(),
});

/**
 * The hit shape the MCP client renders. `tier`, `status`, and `enforcement` are
 * here because `formatDecisions` in `@tently/mcp` prints them in every bundle line
 * (`[MINED/ACTIVE, BLOCKING]`) — before they were returned, that line rendered
 * `[undefined/undefined, undefined]` to the coding agent. `enforcement` is the
 * one the agent most needs: it says whether violating this rule will fail the PR
 * gate or merely earn a note.
 */
const searchResponseSchema = z.object({
  decisions: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      rationale: z.string(),
      tier: decisionTierSchema,
      status: decisionStatusSchema,
      enforcement: decisionEnforcementSchema,
      scope: decisionScopeSchema,
      similarity: z.number().nullable(),
    }),
  ),
});

const errorResponseSchema = z.object({ error: z.string() });

/** Extract a bearer token from the Authorization header, or null. */
function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

export async function decisionsRoutes(app: FastifyInstance, opts: { config: Config }) {
  const { config } = opts;

  app.withTypeProvider<ZodTypeProvider>().post(
    '/v1/decisions/search',
    {
      // A search body is small (query + a few paths); cap it tightly. Oversized → 413.
      bodyLimit: config.SEARCH_BODY_LIMIT_BYTES,
      // Tighter rate-limit cap, keyed by the API key via the global keyGenerator.
      config: {
        rateLimit: {
          max: config.RATE_LIMIT_SEARCH_MAX,
          timeWindow: config.RATE_LIMIT_WINDOW_MS,
        },
      },
      schema: {
        tags: ['decisions'],
        summary: 'Search decisions for the MCP write-time gate',
        body: searchBodySchema,
        response: {
          200: searchResponseSchema,
          401: errorResponseSchema,
          503: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (!app.repositories) {
        return reply.code(503).send({ error: 'Database is not configured.' });
      }

      const token = bearerToken(request);
      if (!token) {
        return reply.code(401).send({ error: 'Missing or malformed Authorization header.' });
      }

      const apiKey = await app.repositories.apiKeys.findByHashedKey(hashApiKey(token));
      if (!apiKey || apiKey.revokedAt) {
        return reply.code(401).send({ error: 'Invalid API key.' });
      }
      const orgId = apiKey.orgId;

      const { query, repos, paths, limit } = request.body;
      let { repoId } = request.body;

      // Without a repo filter, decisions mined from the org's other repos — most
      // of them unscoped, so they match any path — crowd out the ones for the
      // repo the agent is editing.
      for (const slug of repoId ? [] : (repos ?? [])) {
        if (!REPO_SLUG.test(slug)) continue;
        repoId = (await app.repositories.repos.findByFullName(orgId, slug))?.id;
        if (repoId) break;
      }

      const { embeddings } = await app.embedder.embed({
        texts: [query],
        kind: 'query',
        attribution: { orgId },
      });
      const queryEmbedding = embeddings[0];

      // `repoId` is optional: set when the caller scoped the search (the PR
      // reviewer's UUID, or the MCP client's first connected `repos` slug), omitted for an
      // org-wide search. The repository keeps the query org-scoped either way.
      const searchQuery: DecisionSearchQuery = {
        orgId,
        queryEmbedding,
        paths,
        statuses: ['ACTIVE'],
        ...(repoId ? { repoId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };

      const hits = await app.repositories.decisions.search(searchQuery);

      return reply.code(200).send({
        decisions: hits.map((hit) => ({
          id: hit.decision.id,
          title: hit.decision.title,
          rationale: hit.decision.rationale,
          tier: hit.decision.tier,
          status: hit.decision.status,
          enforcement: hit.decision.enforcement,
          scope: hit.decision.scope,
          similarity: hit.similarity,
        })),
      });
    },
  );
}
