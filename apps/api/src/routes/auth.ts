import { randomBytes } from 'node:crypto';
import { type Role, roleSchema } from '@repo/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  buildAuthorizeUrl,
  exchangeCodeForToken,
  fetchGithubOrgs,
  fetchGithubPrimaryEmail,
  fetchGithubUser,
  fetchGithubVerifiedEmails,
} from '../auth/github-oauth.js';
import { provisionUser } from '../auth/provisioning.js';
import { type Config, isGithubOauthConfigured } from '../config.js';
import { rememberWorkspace, rememberedWorkspace } from '../lib/last-workspace.js';

// GitHub sends `error` (e.g. access_denied when the user cancels) instead of
// `code`; both arrive here and end on the login page, never as raw JSON.
const callbackQuerySchema = z.object({
  code: z.string().min(1).optional(),
  state: z.string().optional(),
  error: z.string().optional(),
});

/** A placeholder origin to resolve against: only its sameness matters. */
const INTERNAL_ORIGIN = 'https://app.invalid';

/**
 * Sanitize a post-login `next` to a safe in-app path (defends against open
 * redirects). It is resolved the way a browser resolves it — URL parsing drops
 * tabs and newlines, so `/\t/evil.com` is `//evil.com` — and kept only when it
 * stays on the same origin, as its normalized path, query and hash. Anything
 * absolute, protocol-relative, backslashed or carrying a control character
 * falls back to the dashboard.
 */
export function safeNextPath(next: string | undefined): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
  if (!next || !next.startsWith('/') || /[\u0000-\u001f\u007f\\]/.test(next)) {
    return '/overview';
  }
  try {
    const url = new URL(next, INTERNAL_ORIGIN);
    if (url.origin !== INTERNAL_ORIGIN) return '/overview';
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return '/overview';
  }
}

/**
 * Back to the dashboard's login page with an `error` code it has copy for,
 * keeping the destination the sign-in started from.
 */
function loginRedirect(webOrigin: string, error: string, request: FastifyRequest): string {
  const params = new URLSearchParams({ error });
  const next = request.session.oauthNext;
  if (next && next !== '/overview') params.set('next', next);
  return `${webOrigin}/login?${params.toString()}`;
}

const meResponseSchema = z.object({
  userId: z.string().uuid(),
  orgId: z.string().uuid(),
  githubUserId: z.number(),
  githubLogin: z.string(),
  /** Display name of the caller's org. */
  orgName: z.string(),
  /** GitHub login the org maps to, if any. */
  orgLogin: z.string().nullable(),
  /** The caller's role in the active workspace. */
  role: roleSchema,
});

export async function authRoutes(app: FastifyInstance, opts: { config: Config }) {
  const { config } = opts;
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // Tighter rate-limit cap for the OAuth endpoints (keyed by IP), applied to
  // both the start and callback below.
  const authRateLimit = {
    rateLimit: { max: config.RATE_LIMIT_AUTH_MAX, timeWindow: config.RATE_LIMIT_WINDOW_MS },
  };

  // Start the OAuth flow: set a CSRF state in the session and redirect to GitHub.
  // A `next` path (e.g. an invite accept page a signed-out user landed on) is
  // stashed in the session so the callback can return there after login.
  typed.get(
    '/v1/auth/github',
    {
      config: authRateLimit,
      schema: {
        tags: ['auth'],
        summary: 'Begin GitHub OAuth login',
        querystring: z.object({ next: z.string().optional() }),
        response: { 302: z.null(), 503: z.object({ error: z.string() }) },
      },
    },
    async (request, reply) => {
      if (!isGithubOauthConfigured(config)) {
        return reply.code(503).send({ error: 'GitHub OAuth is not configured.' });
      }
      const state = randomBytes(16).toString('hex');
      request.session.oauthState = state;
      request.session.oauthNext = safeNextPath(request.query.next);
      return reply.redirect(buildAuthorizeUrl(config, state));
    },
  );

  // OAuth callback: verify state, exchange code, provision tenant, set session.
  typed.get(
    '/v1/auth/github/callback',
    {
      config: authRateLimit,
      schema: {
        tags: ['auth'],
        summary: 'GitHub OAuth callback',
        querystring: callbackQuerySchema,
        response: {
          302: z.null(),
          400: z.object({ error: z.string() }),
          503: z.object({ error: z.string() }),
        },
      },
    },
    async (request, reply) => {
      if (!isGithubOauthConfigured(config)) {
        return reply.code(503).send({ error: 'GitHub OAuth is not configured.' });
      }
      if (!app.repositories) {
        return reply.code(503).send({ error: 'Database is not configured.' });
      }

      const { code, state, error } = request.query;
      // Cancelled on GitHub (or GitHub refused): back to the login page with a
      // message, keeping where the user was headed.
      if (error || !code) {
        request.session.oauthState = undefined;
        return reply.redirect(loginRedirect(config.WEB_ORIGIN, 'oauth_cancelled', request));
      }
      // A stale or second tab, or the back button: start over from login.
      if (!request.session.oauthState || request.session.oauthState !== state) {
        return reply.redirect(loginRedirect(config.WEB_ORIGIN, 'oauth_state', request));
      }
      request.session.oauthState = undefined;

      // GitHub refusing the code (expired, already used) or failing outright
      // lands on the login page to start again — never raw JSON on this origin.
      let accessToken: string;
      let githubUser: Awaited<ReturnType<typeof fetchGithubUser>>;
      try {
        accessToken = await exchangeCodeForToken(config, code);
        githubUser = await fetchGithubUser(accessToken);
      } catch (err) {
        request.log.warn({ err }, 'auth: GitHub token exchange failed');
        return reply.redirect(loginRedirect(config.WEB_ORIGIN, 'oauth_failed', request));
      }
      // Resolve a real email even when the profile email is private: the primary
      // verified address via `user:email`. Best-effort — never blocks login.
      const email = githubUser.email ?? (await fetchGithubPrimaryEmail(accessToken));

      // Every verified email on the account: email invites addressed to any of
      // them can be accepted (see the workspace routes).
      const verifiedEmails = await fetchGithubVerifiedEmails(accessToken);

      const { orgId, user } = await provisionUser(app.repositories, { ...githubUser, email });

      // The accounts under which the App may be installed for this user: their
      // personal login plus every org they belong to. Deduped, personal first.
      // Best-effort — a failed org lookup just narrows the picker to the
      // personal login rather than blocking login.
      const orgLogins = await fetchGithubOrgs(accessToken);
      const githubLogins = [...new Set([user.githubLogin, ...orgLogins])];

      // Land in the workspace this browser last used, if the account is still a
      // member of it; else the personal one (provisionUser guarantees that
      // membership, as owner).
      let active: { orgId: string; role: Role } = { orgId, role: 'owner' };
      const remembered = rememberedWorkspace(request);
      if (remembered && remembered !== orgId) {
        const membership = await app.repositories.memberships.findForUser(
          remembered,
          user.githubUserId,
        );
        if (membership) active = { orgId: remembered, role: membership.role };
      }

      request.session.user = {
        userId: user.id,
        orgId: active.orgId,
        role: active.role,
        githubUserId: user.githubUserId,
        githubLogin: user.githubLogin,
        // Verified primary email, captured here so invite acceptance can bind an
        // email invite to its address without trusting any request value.
        email: email ?? null,
        verifiedEmails,
        githubLogins,
      };

      rememberWorkspace(reply, active.orgId, config.NODE_ENV === 'production');

      // Return to where login started (e.g. an invite accept page), else the
      // dashboard. `next` was sanitized to an internal path when it was stashed.
      const next = request.session.oauthNext ?? '/overview';
      request.session.oauthNext = undefined;
      return reply.redirect(`${config.WEB_ORIGIN}${next}`);
    },
  );

  // Current session identity.
  typed.get(
    '/v1/auth/me',
    {
      schema: {
        tags: ['auth'],
        summary: 'Current authenticated user',
        response: {
          200: meResponseSchema,
          401: z.object({ error: z.string() }),
          403: z.object({ error: z.string() }),
          503: z.object({ error: z.string() }),
        },
      },
    },
    async (request, reply) => {
      const sessionUser = request.session.user;
      if (!sessionUser) {
        return reply.code(401).send({ error: 'Not authenticated.' });
      }
      if (!app.repositories) {
        return reply.code(503).send({ error: 'Database is not configured.' });
      }
      // The org carries the display name; look it up by the session's orgId (a
      // pre-scope SECURITY DEFINER lookup).
      const org = await app.repositories.orgs.findById(sessionUser.orgId);
      if (!org) {
        return reply.code(401).send({ error: 'Not authenticated.' });
      }
      // Re-derive the role from membership so a revoked/changed membership is
      // reflected immediately (and confirms the caller still belongs here).
      const membership = await app.repositories.memberships.findForUser(
        sessionUser.orgId,
        sessionUser.githubUserId,
      );
      if (!membership) {
        return reply.code(403).send({ error: 'You are no longer a member of this workspace.' });
      }
      return {
        userId: sessionUser.userId,
        orgId: sessionUser.orgId,
        githubUserId: sessionUser.githubUserId,
        githubLogin: sessionUser.githubLogin,
        orgName: org.name,
        orgLogin: org.githubLogin,
        role: membership.role,
      };
    },
  );

  // Log out: destroy the session.
  typed.post(
    '/v1/auth/logout',
    {
      schema: {
        tags: ['auth'],
        summary: 'Log out',
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      await request.session.destroy();
      // Explicitly expire the cookie in the browser too — destroying the
      // server-side session alone can leave a stale cookie that a refresh
      // re-presents, making logout look like it "didn't stick".
      reply.clearCookie('tently_session', { path: '/' });
      return reply.code(204).send();
    },
  );
}
