import type { ApiKey } from '@repo/core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { type AuthorizedMember, authorize } from '../auth/authorization.js';
import { generateRawApiKey, hashApiKey, lastFour } from '../lib/api-key.js';
import { recordAudit } from '../lib/audit.js';

/**
 * API-key management — session-authenticated, org-scoped CRUD the dashboard uses
 * to provision the keys the MCP write-time gate authenticates with.
 *
 * A key authorizes exactly one thing: `POST /v1/decisions/search`, a read of the
 * workspace's ACTIVE decisions (no writes, nothing a member can't already see in
 * the dashboard). So any member can mint their own key; owners see and can revoke
 * every key, members only their own; viewers mint none. A key records its creator
 * and authenticates only while that person is still a member (`api_key_by_hash`),
 * so removing someone retires their keys. Keys from before creators were recorded
 * have none: owner-managed, and not tied to anyone's membership.
 *
 * Auth mirrors the dashboard routes (`authorize` re-derives workspace membership
 * per request): no session → 401, non-member → 403, another org's key → 404,
 * never leaked. The raw key is returned exactly once at creation; only its
 * SHA-256 hash (the exact form the `/v1/decisions/search` auth path looks up)
 * and a short non-secret display suffix are persisted — a leaked list can never
 * reconstruct a usable key.
 */

const errorSchema = z.object({ error: z.string() });

const createKeyBodySchema = z.object({
  /** Human label for the key; defaults to `default` when omitted. */
  name: z.string().min(1).max(200).optional(),
});

/** The raw `key` is present here and nowhere else — shown once, never re-fetchable. */
const createKeyResponseSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  key: z.string(),
  createdAt: z.coerce.date(),
});

const keyListItemSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  createdAt: z.coerce.date(),
  revokedAt: z.coerce.date().nullable(),
  /** Last few characters of the raw key, for identifying it in the UI. */
  lastFour: z.string().nullable(),
  /** The last request the key authenticated; null = never used. */
  lastUsedAt: z.coerce.date().nullable(),
  /** GitHub login of who minted it; null for keys from before that was recorded. */
  createdByLogin: z.string().nullable(),
});

const keysListResponseSchema = z.object({ keys: z.array(keyListItemSchema) });

const idParamsSchema = z.object({ id: z.string().uuid() });

/** The caller minted this key. A key with no recorded creator belongs to nobody. */
function isOwnKey(key: ApiKey, auth: AuthorizedMember): boolean {
  return key.createdByGithubUserId !== null && key.createdByGithubUserId === auth.githubUserId;
}

/** Owners manage every key; anyone else only the keys they minted. */
function canManage(key: ApiKey, auth: AuthorizedMember): boolean {
  return auth.role === 'owner' || isOwnKey(key, auth);
}

export async function keysRoutes(app: FastifyInstance) {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // Mint a new org-scoped key for the caller. The raw key is generated here,
  // hashed, and only the hash + display suffix are stored; the raw value is
  // returned once.
  typed.post(
    '/v1/keys',
    {
      schema: {
        tags: ['keys'],
        summary: 'Create an org-scoped API key (raw key returned once)',
        body: createKeyBodySchema,
        response: {
          201: createKeyResponseSchema,
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      // A key only reads ACTIVE decisions, so members may mint their own (it is
      // retired when they leave the workspace). Viewers are the read-only seat.
      const auth = await authorize(app, request, 'member');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });

      const name = request.body.name ?? 'default';
      const raw = generateRawApiKey();
      const created = await app.repositories.apiKeys.create({
        orgId: auth.orgId,
        name,
        prefix: lastFour(raw),
        hashedKey: hashApiKey(raw),
        createdBy: { githubUserId: auth.githubUserId, login: auth.githubLogin },
      });
      // The name and the last four only — never the key.
      await recordAudit(app, request, auth, {
        action: 'api_key.created',
        subjectType: 'api_key',
        subjectId: created.id,
        subjectLabel: `${created.name} (…${created.prefix})`,
      });

      return reply.code(201).send({
        id: created.id,
        name: created.name,
        key: raw,
        createdAt: created.createdAt,
      });
    },
  );

  // List the keys the caller can manage: an owner sees the workspace's, anyone
  // else the ones they minted (so every listed live key is revocable). Never returns the raw key or its hash — only the non-secret metadata needed
  // to identify and manage each key.
  typed.get(
    '/v1/keys',
    {
      schema: {
        tags: ['keys'],
        summary: 'List the API keys the caller can manage (no secrets)',
        response: {
          200: keysListResponseSchema,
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

      const keys = await app.repositories.apiKeys.listByOrg(auth.orgId);
      return reply.code(200).send({
        keys: keys
          .filter((k) => canManage(k, auth))
          .map((k) => ({
            id: k.id,
            name: k.name,
            createdAt: k.createdAt,
            revokedAt: k.revokedAt,
            lastFour: k.prefix,
            lastUsedAt: k.lastUsedAt,
            createdByLogin: k.createdByLogin,
          })),
      });
    },
  );

  // Revoke a key (org-scoped). A key in another org reads as 404; someone else's
  // key, for a non-owner, is 403. Revocation sets `revoked_at`; the search auth
  // path rejects any key with it set.
  typed.delete(
    '/v1/keys/:id',
    {
      schema: {
        tags: ['keys'],
        summary: 'Revoke an org API key',
        params: idParamsSchema,
        response: {
          204: z.null(),
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      // Any member may retire their own key — including one demoted to viewer
      // since minting it. Whose key it is decides the rest (`canManage`).
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const { orgId } = auth;

      // Org-scoped existence check first, so another org's key is a 404.
      const existing = await app.repositories.apiKeys.findById(orgId, request.params.id);
      if (!existing) return reply.code(404).send({ error: 'API key not found.' });
      if (!canManage(existing, auth)) {
        return reply
          .code(403)
          .send({ error: 'Only a workspace owner can revoke a key someone else created.' });
      }

      await app.repositories.apiKeys.revoke(orgId, existing.id);
      await recordAudit(app, request, auth, {
        action: 'api_key.revoked',
        subjectType: 'api_key',
        subjectId: existing.id,
        subjectLabel: `${existing.name} (…${existing.prefix})`,
      });
      return reply.code(204).send();
    },
  );
}
