import { type Role, roleAtLeast } from '@repo/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/**
 * Authorization for workspace-scoped routes.
 *
 * SECURITY CONTRACT: the membership lookup uses the *session's* verified
 * `githubUserId` + active `orgId` — never a value from the request body/query.
 * The `db` SECURITY DEFINER functions bypass RLS and trust their args, so binding
 * them to the session here is what prevents IDOR (enumerating others' workspaces)
 * and invite-hijack. Role is re-derived from `memberships` on every call, so a
 * revoked/downgraded membership takes effect immediately — the cached
 * `session.user.role` is display-only.
 */

export interface AuthorizedMember {
  ok: true;
  /** Active workspace id (the request scope). */
  orgId: string;
  role: Role;
  githubUserId: number;
  githubLogin: string;
}

export interface AuthzFailure {
  ok: false;
  code: 401 | 403 | 503;
  error: string;
}

export type AuthzResult = AuthorizedMember | AuthzFailure;

/**
 * Resolve and authorize the caller in their active workspace, requiring at least
 * `min` role. Returns a discriminated result the route maps to a reply.
 */
export async function authorize(
  app: FastifyInstance,
  request: FastifyRequest,
  min: Role,
): Promise<AuthzResult> {
  const user = request.session.user;
  if (!user) return { ok: false, code: 401, error: 'Not authenticated.' };
  if (!app.repositories) return { ok: false, code: 503, error: 'Database is not configured.' };

  // Bind to the SESSION identity — the whole security model hinges on this.
  const membership = await app.repositories.memberships.findForUser(user.orgId, user.githubUserId);
  if (!membership) return { ok: false, code: 403, error: 'Not a member of this workspace.' };
  if (!roleAtLeast(membership.role, min)) {
    return { ok: false, code: 403, error: 'You do not have permission to do that.' };
  }
  return {
    ok: true,
    orgId: user.orgId,
    role: membership.role,
    githubUserId: user.githubUserId,
    githubLogin: user.githubLogin,
  };
}
