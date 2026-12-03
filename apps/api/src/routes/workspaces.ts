import { randomBytes } from 'node:crypto';
import {
  InviteAcceptError,
  type InviteRefusal,
  type Role,
  inviteKindSchema,
  roleSchema,
} from '@repo/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authorize } from '../auth/authorization.js';
import type { Config } from '../config.js';
import { recordAudit } from '../lib/audit.js';
import { rememberWorkspace } from '../lib/last-workspace.js';

const errorSchema = z.object({ error: z.string() });

/** How many workspaces one user may belong to — an abuse/DoS guard. */
const MAX_WORKSPACES_PER_USER = 20;

const workspaceSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  githubLogin: z.string().nullable(),
  createdAt: z.coerce.date(),
  /** The caller's role in this workspace. */
  role: roleSchema,
});

const memberSchema = z.object({
  githubUserId: z.number(),
  githubLogin: z.string(),
  email: z.string().nullable(),
  role: roleSchema,
  joinedAt: z.coerce.date(),
});

const inviteSchema = z.object({
  id: z.string().uuid(),
  role: roleSchema,
  kind: inviteKindSchema,
  invitedEmail: z.string().nullable(),
  token: z.string(),
  status: z.string(),
  maxUses: z.number().nullable(),
  usedCount: z.number(),
  expiresAt: z.coerce.date().nullable(),
  createdAt: z.coerce.date(),
});

/** An incoming invite (addressed to the caller's email) for the "received" list. */
const receivedInviteSchema = z.object({
  token: z.string(),
  role: roleSchema,
  orgId: z.string().uuid(),
  orgName: z.string(),
  expiresAt: z.coerce.date().nullable(),
  createdAt: z.coerce.date(),
});

/** A CSPRNG invite token — never client-supplied (security contract #4). */
function newInviteToken(): string {
  return randomBytes(24).toString('base64url');
}

/** Absolute accept-page URL for a token (the web app's origin, not the API's). */
function acceptUrl(webOrigin: string, token: string): string {
  return `${webOrigin}/invite/${token}`;
}

/** Org-keyed rate-limit key so the invite cap is per-workspace, not per-IP. */
function inviteRateKey(request: FastifyRequest): string {
  return request.session?.user?.orgId ?? request.ip;
}

export async function workspaceRoutes(app: FastifyInstance, opts: { config: Config }) {
  const { config } = opts;
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const secureCookies = config.NODE_ENV === 'production';

  // ----- Workspaces -------------------------------------------------------

  // Every workspace the caller belongs to — the switcher's data. Uses the
  // SESSION's github id, never a param (contract #1).
  typed.get(
    '/v1/workspaces',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'List the workspaces the caller belongs to',
        response: {
          200: z.object({ workspaces: z.array(workspaceSchema) }),
          401: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const user = request.session.user;
      if (!user) return reply.code(401).send({ error: 'Not authenticated.' });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const list = await app.repositories.memberships.listForUser(user.githubUserId);
      return { workspaces: list.map((w) => ({ ...w.org, role: w.role })) };
    },
  );

  // Create a new (team) workspace; the creator becomes its owner (in the same
  // transaction) and it becomes the active workspace.
  typed.post(
    '/v1/workspaces',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Create a workspace',
        body: z.object({ name: z.string().min(1).max(120) }),
        response: {
          201: workspaceSchema,
          401: errorSchema,
          409: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const user = request.session.user;
      if (!user) return reply.code(401).send({ error: 'Not authenticated.' });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });

      const mine = await app.repositories.memberships.listForUser(user.githubUserId);
      if (mine.length >= MAX_WORKSPACES_PER_USER) {
        return reply
          .code(409)
          .send({ error: 'You have reached the maximum number of workspaces.' });
      }

      const org = await app.repositories.orgs.createWorkspace({
        name: request.body.name,
        githubUserId: user.githubUserId,
        githubLogin: user.githubLogin,
      });
      // Make it active.
      request.session.user = { ...user, orgId: org.id, role: 'owner' };
      rememberWorkspace(reply, org.id, secureCookies);
      return reply.code(201).send({ ...org, role: 'owner' });
    },
  );

  // Switch the active workspace — only to one the caller is a member of.
  typed.post(
    '/v1/workspaces/switch',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Switch the active workspace',
        body: z.object({ orgId: z.string().uuid() }),
        response: { 200: workspaceSchema, 401: errorSchema, 403: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      const user = request.session.user;
      if (!user) return reply.code(401).send({ error: 'Not authenticated.' });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });

      const target = request.body.orgId;
      const membership = await app.repositories.memberships.findForUser(target, user.githubUserId);
      if (!membership) return reply.code(403).send({ error: 'Not a member of that workspace.' });
      const org = await app.repositories.orgs.findById(target);
      if (!org) return reply.code(403).send({ error: 'Workspace not found.' });

      request.session.user = { ...user, orgId: target, role: membership.role };
      rememberWorkspace(reply, target, secureCookies);
      return { ...org, role: membership.role };
    },
  );

  // Update the active workspace's settings (owner only): its name.
  typed.patch(
    '/v1/workspaces/active',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Update the active workspace (name)',
        body: z.object({ name: z.string().min(1).max(120) }),
        response: { 200: workspaceSchema, 401: errorSchema, 403: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const before = await app.repositories!.orgs.findById(auth.orgId);
      const org = await app.repositories!.orgs.update(auth.orgId, { name: request.body.name });
      if (before && before.name !== org.name) {
        await recordAudit(app, request, auth, {
          action: 'workspace.renamed',
          subjectType: 'workspace',
          subjectLabel: org.name,
          data: { from: before.name, to: org.name },
        });
      }
      return { ...org, role: auth.role };
    },
  );

  // Delete the active workspace (owner only). Cascades to all its data. Not the
  // personal one: every account keeps it (sign-in would only make it again).
  typed.delete(
    '/v1/workspaces/active',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Delete the active workspace',
        response: {
          204: z.null(),
          401: errorSchema,
          403: errorSchema,
          409: z.object({ error: z.string(), code: z.literal('personal_workspace') }),
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const org = await app.repositories!.orgs.findById(auth.orgId);
      if (org?.githubLogin) {
        return reply.code(409).send({
          error: 'A personal workspace can’t be deleted. Delete its repositories instead.',
          code: 'personal_workspace' as const,
        });
      }
      await app.repositories!.orgs.remove(auth.orgId);
      // Drop the caller onto another workspace they own/belong to, if any.
      const remaining = (await app.repositories!.memberships.listForUser(auth.githubUserId)).filter(
        (w) => w.org.id !== auth.orgId,
      );
      const next = remaining[0];
      if (next && request.session.user) {
        request.session.user = { ...request.session.user, orgId: next.org.id, role: next.role };
      }
      return reply.code(204).send();
    },
  );

  // ----- Members ----------------------------------------------------------

  typed.get(
    '/v1/workspaces/active/members',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'List members of the active workspace',
        response: {
          200: z.object({ members: z.array(memberSchema) }),
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const members = await app.repositories!.memberships.listMembers(auth.orgId);
      return { members };
    },
  );

  typed.patch(
    '/v1/workspaces/active/members/:githubUserId',
    {
      schema: {
        tags: ['workspaces'],
        summary: "Change a member's role (owner only)",
        params: z.object({ githubUserId: z.coerce.number().int() }),
        body: z.object({ role: roleSchema }),
        response: {
          200: memberSchema,
          401: errorSchema,
          403: errorSchema,
          409: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const target = request.params.githubUserId;
      const nextRole = request.body.role;

      const guard = await guardLastOwner(app, auth.orgId, target, nextRole);
      if (guard) return reply.code(409).send({ error: guard });

      const members = await app.repositories!.memberships.listMembers(auth.orgId);
      const previous = members.find((m) => m.githubUserId === target);
      await app.repositories!.memberships.updateRole(auth.orgId, target, nextRole);
      const member = (await app.repositories!.memberships.listMembers(auth.orgId)).find(
        (m) => m.githubUserId === target,
      );
      if (!member) return reply.code(403).send({ error: 'Member not found.' });
      if (previous && previous.role !== member.role) {
        await recordAudit(app, request, auth, {
          action: 'member.role_changed',
          subjectType: 'member',
          subjectId: String(target),
          subjectLabel: member.githubLogin,
          data: { from: previous.role, to: member.role },
        });
      }
      return member;
    },
  );

  typed.delete(
    '/v1/workspaces/active/members/:githubUserId',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Remove a member (owner only, or self-leave)',
        params: z.object({ githubUserId: z.coerce.number().int() }),
        response: {
          204: z.null(),
          401: errorSchema,
          403: errorSchema,
          409: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      // Members can remove themselves (leave); removing anyone else needs owner.
      const self = request.session.user?.githubUserId;
      const target = request.params.githubUserId;
      const auth = await authorize(app, request, target === self ? 'viewer' : 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });

      // Removing (or leaving as) the last owner is blocked — transfer first.
      const guard = await guardLastOwner(app, auth.orgId, target, null);
      if (guard) return reply.code(409).send({ error: guard });

      const removed = (await app.repositories!.memberships.listMembers(auth.orgId)).find(
        (m) => m.githubUserId === target,
      );
      await app.repositories!.memberships.remove(auth.orgId, target);
      if (removed) {
        await recordAudit(app, request, auth, {
          action: target === self ? 'member.left' : 'member.removed',
          subjectType: 'member',
          subjectId: String(target),
          subjectLabel: removed.githubLogin,
          data: { role: removed.role },
        });
      }

      // Self-leave of the ACTIVE workspace: re-point the session to another
      // membership, else the session's orgId stays on a workspace the caller no
      // longer belongs to and every following request 403s. (Users always retain
      // their personal workspace, which they can't leave as its last owner, so a
      // fallback normally exists.)
      if (target === self && request.session.user) {
        const remaining = (await app.repositories!.memberships.listForUser(target)).filter(
          (w) => w.org.id !== auth.orgId,
        );
        const next = remaining[0];
        if (next) {
          request.session.user = { ...request.session.user, orgId: next.org.id, role: next.role };
        }
      }
      return reply.code(204).send();
    },
  );

  // ----- Invites ----------------------------------------------------------

  typed.get(
    '/v1/workspaces/active/invites',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'List pending invites (owner only)',
        response: {
          200: z.object({ invites: z.array(inviteSchema) }),
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const invites = await app.repositories!.invites.listPending(auth.orgId);
      return { invites };
    },
  );

  typed.post(
    '/v1/workspaces/active/invites',
    {
      // Org-keyed rate limit: each email invite sends mail to an arbitrary
      // address, so cap invite creation per workspace (not per IP) to bound the
      // outbound-email/spam surface.
      config: {
        rateLimit: {
          max: config.INVITE_RATE_MAX,
          timeWindow: config.INVITE_RATE_WINDOW_MS,
          keyGenerator: inviteRateKey,
        },
      },
      schema: {
        tags: ['workspaces'],
        summary:
          'Create an invite: email (sent to an address) or shareable link (member/viewer only)',
        body: z.object({
          role: roleSchema,
          kind: inviteKindSchema,
          email: z.string().email().optional(),
          maxUses: z.number().int().positive().optional(),
          expiresInDays: z.number().int().positive().max(90).optional(),
        }),
        response: {
          201: inviteSchema,
          400: errorSchema,
          401: errorSchema,
          403: errorSchema,
          409: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const { role, kind, email, maxUses, expiresInDays } = request.body;

      if (kind === 'email' && !email) {
        return reply.code(400).send({ error: 'An email invite needs a recipient address.' });
      }
      // Invites can NEVER grant owner — a bearer link/email that mints an owner is
      // a workspace-takeover-on-leak. Ownership is only ever granted in-app by an
      // existing owner promoting a joined member (PATCH .../members/:id). Applies
      // to both kinds (email and link).
      if (role === 'owner') {
        return reply.code(400).send({
          error: 'Invites cannot grant the owner role. Invite as member/viewer, then promote.',
        });
      }

      // Don't invite someone who is already a member, and don't stack duplicate
      // pending invites for the same address. Membership is keyed on the GitHub
      // identity, so the member match is on the stored primary verified email
      // (best-effort — a member who joined under a different address won't match;
      // the accept path stays idempotent as the backstop).
      if (kind === 'email' && email) {
        const target = email.toLowerCase();
        const members = await app.repositories!.memberships.listMembers(auth.orgId);
        if (members.some((m) => m.email?.toLowerCase() === target)) {
          return reply.code(409).send({ error: 'That email already belongs to a member.' });
        }
        const pending = await app.repositories!.invites.listPending(auth.orgId);
        if (pending.some((i) => i.invitedEmail?.toLowerCase() === target)) {
          return reply.code(409).send({ error: 'A pending invite for that email already exists.' });
        }
      }

      // Invites always expire — default to 7 days when the caller doesn't set one,
      // so a leaked/forgotten link doesn't stay redeemable forever.
      const days = expiresInDays ?? 7;
      const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
      const invite = await app.repositories!.invites.create({
        orgId: auth.orgId,
        role,
        kind,
        invitedEmail: kind === 'email' ? email! : null,
        token: newInviteToken(),
        invitedByGithubUserId: auth.githubUserId,
        maxUses: kind === 'link' ? (maxUses ?? null) : null,
        expiresAt,
      });

      // Deliver the email (best-effort): the invite already exists, and the owner
      // can also copy the link, so a send failure doesn't fail the request.
      if (invite.kind === 'email' && invite.invitedEmail) {
        try {
          const org = await app.repositories!.orgs.findById(auth.orgId);
          await app.email.sendInvite({
            to: invite.invitedEmail,
            workspaceName: org?.name ?? 'a workspace',
            role: invite.role,
            invitedByLogin: auth.githubLogin,
            acceptUrl: acceptUrl(config.WEB_ORIGIN, invite.token),
          });
        } catch (err) {
          app.log.error({ err }, 'invite email send failed');
        }
      }
      await recordAudit(app, request, auth, {
        action: 'invite.created',
        subjectType: 'invite',
        subjectId: invite.id,
        subjectLabel: invite.invitedEmail ?? 'Shareable link',
        data: { role: invite.role, kind: invite.kind },
      });
      return reply.code(201).send(invite);
    },
  );

  typed.delete(
    '/v1/workspaces/active/invites/:id',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Revoke a pending invite (owner only)',
        params: z.object({ id: z.string().uuid() }),
        response: { 204: z.null(), 401: errorSchema, 403: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const invite = (await app.repositories!.invites.listPending(auth.orgId)).find(
        (i) => i.id === request.params.id,
      );
      await app.repositories!.invites.revoke(auth.orgId, request.params.id);
      if (invite) {
        await recordAudit(app, request, auth, {
          action: 'invite.revoked',
          subjectType: 'invite',
          subjectId: invite.id,
          subjectLabel: invite.invitedEmail ?? 'Shareable link',
          data: { role: invite.role, kind: invite.kind },
        });
      }
      return reply.code(204).send();
    },
  );

  // Invites addressed to the caller's email — the "invitations you've received"
  // list. Uses the session user's stored email (never a request value).
  typed.get(
    '/v1/invites/received',
    {
      schema: {
        tags: ['workspaces'],
        summary: "Pending invites addressed to the caller's email",
        response: {
          200: z.object({ invites: z.array(receivedInviteSchema) }),
          401: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const user = request.session.user;
      if (!user) return reply.code(401).send({ error: 'Not authenticated.' });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      // Every address the session verified on GitHub — not the user row, which
      // lives only in the personal workspace, so a team workspace saw nothing.
      const seen = new Set<string>();
      const received = [];
      for (const email of await sessionEmails(app, user)) {
        for (const r of await app.repositories.invites.listForEmail(email)) {
          if (seen.has(r.token)) continue;
          seen.add(r.token);
          received.push(r);
        }
      }
      return {
        invites: received.map((r) => ({
          token: r.token,
          role: r.role,
          orgId: r.orgId,
          orgName: r.orgName,
          expiresAt: r.expiresAt,
          createdAt: r.createdAt,
        })),
      };
    },
  );

  // Preview an invite by token (any logged-in user) — powers the accept page.
  typed.get(
    '/v1/invites/:token',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Preview an invite by token',
        params: z.object({ token: z.string() }),
        response: {
          200: z.object({
            orgId: z.string().uuid(),
            orgName: z.string(),
            role: roleSchema,
            kind: inviteKindSchema,
            /** Who sent it, when they're still a member. */
            invitedBy: z.string().nullable().optional(),
            /** Already a member: accepting would change nothing. */
            alreadyMember: z.boolean().optional(),
            /**
             * An email invite for an address this account hasn't verified on
             * GitHub: accepting would be refused, so say so before the click.
             */
            emailMismatch: z.boolean().optional(),
          }),
          401: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const user = request.session.user;
      if (!user) return reply.code(401).send({ error: 'Not authenticated.' });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const invite = await app.repositories.invites.findByToken(request.params.token);
      if (!invite || invite.status !== 'pending') {
        return reply.code(404).send({ error: 'Invite not found or no longer valid.' });
      }
      if (invite.expiresAt && invite.expiresAt.getTime() <= Date.now()) {
        return reply.code(404).send({ error: INVITE_REFUSAL_MESSAGES.expired });
      }
      if (invite.maxUses !== null && invite.usedCount >= invite.maxUses) {
        return reply.code(404).send({ error: INVITE_REFUSAL_MESSAGES.exhausted });
      }
      const org = await app.repositories.orgs.findById(invite.orgId);
      if (!org) return reply.code(404).send({ error: 'Invite not found or no longer valid.' });
      const [inviter, existing] = await Promise.all([
        app.repositories.memberships.findForUser(org.id, invite.invitedByGithubUserId),
        app.repositories.memberships.findForUser(org.id, user.githubUserId),
      ]);
      const verified = [user.email, ...(user.verifiedEmails ?? [])]
        .filter((e): e is string => typeof e === 'string')
        .map((e) => e.toLowerCase());
      const emailMismatch =
        invite.kind === 'email' &&
        invite.invitedEmail !== null &&
        !verified.includes(invite.invitedEmail.toLowerCase());
      return {
        orgId: org.id,
        orgName: org.name,
        role: invite.role,
        kind: invite.kind,
        invitedBy: inviter?.githubLogin ?? null,
        alreadyMember: existing !== null,
        emailMismatch,
      };
    },
  );

  // Decline an invitation addressed to you (email invites; a link is just not
  // used). Bound to the session's verified email, like accepting.
  typed.post(
    '/v1/invites/:token/decline',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Decline an invite addressed to the authenticated user',
        params: z.object({ token: z.string() }),
        response: { 204: z.null(), 401: errorSchema, 404: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      const user = request.session.user;
      if (!user) return reply.code(401).send({ error: 'Not authenticated.' });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      for (const email of await sessionEmails(app, user)) {
        const orgId = await app.repositories.invites.decline(request.params.token, email);
        if (orgId) {
          await recordAudit(
            app,
            request,
            { orgId, githubUserId: user.githubUserId, githubLogin: user.githubLogin },
            { action: 'invite.declined', subjectType: 'invite', subjectLabel: email },
          );
          return reply.code(204).send(null);
        }
      }
      return reply.code(404).send({ error: 'Invite not found or no longer valid.' });
    },
  );

  // Accept an invite — binds to the SESSION identity (contract #1), never the
  // request. Makes the joined workspace active.
  typed.post(
    '/v1/invites/:token/accept',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Accept an invite as the authenticated user',
        params: z.object({ token: z.string() }),
        response: {
          200: workspaceSchema,
          400: errorSchema,
          401: errorSchema,
          409: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const user = request.session.user;
      if (!user) return reply.code(401).send({ error: 'Not authenticated.' });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });

      let membership: Awaited<ReturnType<typeof app.repositories.invites.accept>>;
      try {
        // github id + login + verified email come from the SESSION, never the
        // request body. The email binds an email invite to its target address.
        membership = await app.repositories.invites.accept(
          request.params.token,
          user.githubUserId,
          user.githubLogin,
          user.email ?? null,
        );
      } catch (err) {
        // A refusal gets copy; anything else is ours (500 + Sentry via the handler).
        if (err instanceof InviteAcceptError) {
          return reply.code(400).send({ error: INVITE_REFUSAL_MESSAGES[err.reason] });
        }
        throw err;
      }

      const org = await app.repositories.orgs.findById(membership.orgId);
      if (!org) return reply.code(400).send({ error: 'Workspace not found.' });
      request.session.user = { ...user, orgId: org.id, role: membership.role };
      rememberWorkspace(reply, org.id, secureCookies);
      await recordAudit(
        app,
        request,
        { orgId: org.id, githubUserId: user.githubUserId, githubLogin: user.githubLogin },
        {
          action: 'member.joined',
          subjectType: 'member',
          subjectId: String(user.githubUserId),
          subjectLabel: user.githubLogin,
          data: { role: membership.role },
        },
      );
      return { ...org, role: membership.role };
    },
  );
}

/**
 * The addresses an invitation may be matched against: the session's own
 * GitHub-verified emails (captured at sign-in — never a request value), lower
 * case, deduped. A session from before verified emails were kept falls back to
 * the user row, which exists in the personal workspace.
 */
async function sessionEmails(
  app: FastifyInstance,
  user: { orgId: string; githubUserId: number; email?: string | null; verifiedEmails?: string[] },
): Promise<string[]> {
  const fromSession = [user.email, ...(user.verifiedEmails ?? [])];
  const emails = fromSession.filter((e): e is string => typeof e === 'string' && e.length > 0);
  if (emails.length === 0) {
    const row = await app.repositories!.users.findByGithubUserId(user.orgId, user.githubUserId);
    if (row?.email) emails.push(row.email);
  }
  return [...new Set(emails.map((e) => e.toLowerCase()))];
}

/**
 * Guard the ≥1-owner invariant (security contract #2): reject demoting/removing
 * the last owner. `nextRole = null` means removal. Returns an error message when
 * the operation would leave the workspace ownerless, else null.
 */
async function guardLastOwner(
  app: FastifyInstance,
  orgId: string,
  targetGithubUserId: number,
  nextRole: Role | null,
): Promise<string | null> {
  // Only relevant if the *target* is currently an owner and is being demoted/removed.
  if (nextRole === 'owner') return null;
  const members = await app.repositories!.memberships.listMembers(orgId);
  const target = members.find((m) => m.githubUserId === targetGithubUserId);
  if (!target || target.role !== 'owner') return null;
  const owners = members.filter((m) => m.role === 'owner').length;
  if (owners <= 1) return 'A workspace must keep at least one owner — transfer ownership first.';
  return null;
}

/** What the person opening an invite link is told when it refuses. */
const INVITE_REFUSAL_MESSAGES: Record<InviteRefusal, string> = {
  not_found: "This invite link isn't valid. Ask a workspace owner for a new one.",
  not_pending: 'This invite has already been used or was revoked.',
  expired: 'This invite has expired. Ask a workspace owner for a new one.',
  email_mismatch:
    'This invite was sent to a different email address. Sign in with the GitHub account that uses that email, or ask for an invite link instead.',
  exhausted: 'This invite link has reached its use limit. Ask a workspace owner for a new one.',
};
