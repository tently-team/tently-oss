import { randomUUID } from 'node:crypto';
import { InviteAcceptError } from '@repo/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { Repositories } from '../plugins/db.js';

const testConfig = loadConfig({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
});

const ORG = '00000000-0000-0000-0000-0000000000c1';
const OTHER = '00000000-0000-0000-0000-0000000000c2';
const OWNER = {
  userId: randomUUID(),
  orgId: ORG,
  role: 'owner' as const,
  githubUserId: 11,
  githubLogin: 'owner',
  githubLogins: ['owner'],
};
const VIEWER = {
  userId: randomUUID(),
  orgId: ORG,
  role: 'viewer' as const,
  githubUserId: 22,
  githubLogin: 'viewer',
  githubLogins: ['viewer'],
};
const OUTSIDER = {
  userId: randomUUID(),
  orgId: OTHER,
  role: 'owner' as const,
  githubUserId: 33,
  githubLogin: 'outsider',
  githubLogins: ['outsider'],
};

type M = {
  orgId: string;
  githubUserId: number;
  githubLogin: string;
  role: string;
  email?: string | null;
};
type I = {
  id: string;
  orgId: string;
  role: string;
  kind: string;
  invitedEmail: string | null;
  token: string;
  invitedByGithubUserId: number;
  status: string;
  maxUses: number | null;
  usedCount: number;
  expiresAt: Date | null;
  createdAt: Date;
};

type O = {
  id: string;
  name: string;
  githubLogin: string | null;
  /** The account that created it. */
  createdBy?: number;
};

function makeFakes(seed: { members?: M[]; orgs?: O[] } = {}) {
  const orgs: O[] = seed.orgs ?? [
    { id: ORG, name: 'Acme', githubLogin: null },
    { id: OTHER, name: 'Other', githubLogin: null },
  ];
  const members: M[] = seed.members ?? [
    { orgId: ORG, githubUserId: OWNER.githubUserId, githubLogin: 'owner', role: 'owner' },
    { orgId: ORG, githubUserId: VIEWER.githubUserId, githubLogin: 'viewer', role: 'viewer' },
    { orgId: OTHER, githubUserId: OUTSIDER.githubUserId, githubLogin: 'outsider', role: 'owner' },
  ];
  const invites: I[] = [];

  const orgRow = (id: string) => {
    const o = orgs.find((x) => x.id === id);
    return o ? { ...o, createdAt: new Date() } : null;
  };

  const repositories = {
    orgs: {
      async findById(id: string) {
        return orgRow(id);
      },
      async create(input: { name: string; githubLogin?: string | null }) {
        const o = {
          id: randomUUID(),
          name: input.name,
          githubLogin: input.githubLogin ?? null,
        };
        orgs.push(o);
        return { ...o, createdAt: new Date() };
      },
      async createWorkspace(input: { name: string; githubUserId: number; githubLogin: string }) {
        const o: O = {
          id: randomUUID(),
          name: input.name,
          githubLogin: null,
          createdBy: input.githubUserId,
        };
        orgs.push(o);
        members.push({
          orgId: o.id,
          githubUserId: input.githubUserId,
          githubLogin: input.githubLogin,
          role: 'owner',
        });
        return { ...o, createdAt: new Date() };
      },
      async update(id: string, patch: { name?: string }) {
        const o = orgs.find((x) => x.id === id)!;
        Object.assign(o, patch);
        return { ...o, createdAt: new Date() };
      },
      async remove(id: string) {
        const i = orgs.findIndex((x) => x.id === id);
        if (i >= 0) orgs.splice(i, 1);
        // Its memberships go with it (the FK cascades).
        for (let j = members.length - 1; j >= 0; j--) {
          if (members[j]!.orgId === id) members.splice(j, 1);
        }
      },
    },
    memberships: {
      async findForUser(orgId: string, gid: number) {
        const m = members.find((x) => x.orgId === orgId && x.githubUserId === gid);
        return m ? { id: randomUUID(), ...m, createdAt: new Date() } : null;
      },
      async listForUser(gid: number) {
        return members
          .filter((m) => m.githubUserId === gid)
          .map((m) => ({ org: orgRow(m.orgId)!, role: m.role }));
      },
      async listMembers(orgId: string) {
        return members
          .filter((m) => m.orgId === orgId)
          .map((m) => ({
            githubUserId: m.githubUserId,
            githubLogin: m.githubLogin,
            email: m.email ?? null,
            role: m.role,
            joinedAt: new Date(),
          }));
      },
      async upsert(input: M) {
        const e = members.find(
          (m) => m.orgId === input.orgId && m.githubUserId === input.githubUserId,
        );
        if (e) e.githubLogin = input.githubLogin;
        else members.push({ ...input });
        return { id: randomUUID(), ...input, createdAt: new Date() };
      },
      async updateRole(orgId: string, gid: number, role: string) {
        const m = members.find((x) => x.orgId === orgId && x.githubUserId === gid);
        if (m) m.role = role;
      },
      async remove(orgId: string, gid: number) {
        const i = members.findIndex((x) => x.orgId === orgId && x.githubUserId === gid);
        if (i >= 0) members.splice(i, 1);
      },
      async count(orgId: string) {
        return members.filter((m) => m.orgId === orgId).length;
      },
      async countByRole(orgId: string, role: string) {
        return members.filter((m) => m.orgId === orgId && m.role === role).length;
      },
    },
    invites: {
      async create(input: Omit<I, 'id' | 'status' | 'usedCount' | 'createdAt'>) {
        const inv: I = {
          id: randomUUID(),
          status: 'pending',
          usedCount: 0,
          createdAt: new Date(),
          ...input,
        };
        invites.push(inv);
        return inv;
      },
      async findByToken(token: string) {
        return invites.find((i) => i.token === token) ?? null;
      },
      async listForEmail(email: string) {
        return invites
          .filter(
            (i) =>
              i.kind === 'email' &&
              i.status === 'pending' &&
              (i.invitedEmail ?? '').toLowerCase() === email.toLowerCase(),
          )
          .map((i) => ({
            token: i.token,
            role: i.role,
            orgId: i.orgId,
            orgName: orgRow(i.orgId)?.name ?? '',
            expiresAt: i.expiresAt,
            createdAt: i.createdAt,
          }));
      },
      async listPending(orgId: string) {
        return invites.filter((i) => i.orgId === orgId && i.status === 'pending');
      },
      async decline(token: string, email: string) {
        const inv = invites.find(
          (i) =>
            i.token === token &&
            i.kind === 'email' &&
            i.status === 'pending' &&
            (i.invitedEmail ?? '').toLowerCase() === email.toLowerCase(),
        );
        if (!inv) return null;
        inv.status = 'declined' as I['status'];
        return inv.orgId;
      },
      async revoke(orgId: string, id: string) {
        const i = invites.find((x) => x.orgId === orgId && x.id === id);
        if (i) i.status = 'revoked';
      },
      async accept(token: string, gid: number, login: string) {
        const inv = invites.find((i) => i.token === token);
        if (token === 'db-down')
          throw new Error('Invalid `prisma.$queryRaw()` invocation: ECONNREFUSED');
        if (!inv) throw new InviteAcceptError('not_found');
        if (inv.status !== 'pending') throw new InviteAcceptError('not_pending');
        const existing = members.find((m) => m.orgId === inv.orgId && m.githubUserId === gid);
        if (existing) existing.githubLogin = login;
        else
          members.push({ orgId: inv.orgId, githubUserId: gid, githubLogin: login, role: inv.role });
        if (inv.kind === 'email') inv.status = 'accepted';
        else inv.usedCount++;
        const m = members.find((x) => x.orgId === inv.orgId && x.githubUserId === gid)!;
        return { id: randomUUID(), ...m, createdAt: new Date() };
      },
    },
    users: {
      async findByGithubUserId(_orgId: string, gid: number) {
        return gid === OWNER.githubUserId ? { email: 'owner@example.com' } : null;
      },
    },
    apiKeys: {},
    repos: {},
    decisions: {},
    findings: {},
    indexState: {},
  } as unknown as Repositories;

  return { repositories, members, invites, orgs };
}

let openApp: FastifyInstance | null = null;
afterEach(async () => {
  await openApp?.close();
  openApp = null;
});

async function build(repositories: Repositories): Promise<FastifyInstance> {
  const app = await buildApp({ config: testConfig, deps: { repositories } });
  app.post('/__test__/login', async (request) => {
    request.session.user = JSON.parse(request.headers['x-test-user'] as string);
    return { ok: true };
  });
  await app.ready();
  openApp = app;
  return app;
}

async function login(app: FastifyInstance, user: unknown): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/__test__/login',
    headers: { 'x-test-user': JSON.stringify(user) },
  });
  const c = res.cookies.find((x) => x.name === 'tently_session')!;
  return `${c.name}=${c.value}`;
}

describe('workspaces — authorization + invites', () => {
  it('lists the caller’s workspaces from their memberships', async () => {
    const app = await build(makeFakes().repositories);
    const cookie = await login(app, OWNER);
    const res = await app.inject({ method: 'GET', url: '/v1/workspaces', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().workspaces.map((w: { id: string }) => w.id)).toEqual([ORG]);
  });

  it('switch to a workspace you are not a member of → 403', async () => {
    const app = await build(makeFakes().repositories);
    const cookie = await login(app, OWNER);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/switch',
      headers: { cookie },
      payload: { orgId: OTHER },
    });
    expect(res.statusCode).toBe(403);
  });

  it('a viewer cannot create an invite → 403', async () => {
    const app = await build(makeFakes().repositories);
    const cookie = await login(app, VIEWER);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/active/invites',
      headers: { cookie },
      payload: { role: 'member', kind: 'link' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('lists them from a team workspace too, matched on the session’s verified emails', async () => {
    const { repositories, invites } = makeFakes();
    invites.push({
      id: randomUUID(),
      orgId: ORG,
      role: 'member',
      kind: 'email',
      invitedEmail: 'Outsider@Example.com',
      token: 'team-token',
      invitedByGithubUserId: OWNER.githubUserId,
      status: 'pending',
      maxUses: null,
      usedCount: 0,
      expiresAt: null,
      createdAt: new Date(),
    });
    const app = await build(repositories);
    // Active in a team workspace, where no user row exists for them.
    const cookie = await login(app, {
      ...OUTSIDER,
      email: 'outsider@example.com',
      verifiedEmails: ['outsider@example.com', 'o@work.example'],
    });
    const res = await app.inject({
      method: 'GET',
      url: '/v1/invites/received',
      headers: { cookie },
    });
    expect(res.json().invites.map((i: { token: string }) => i.token)).toEqual(['team-token']);
  });

  it('lists invites received at the caller’s email (cross-workspace)', async () => {
    const { repositories, invites } = makeFakes();
    // An email invite addressed to OWNER's stored email, in a workspace they
    // aren't active in.
    invites.push({
      id: randomUUID(),
      orgId: OTHER,
      role: 'member',
      kind: 'email',
      invitedEmail: 'owner@example.com',
      token: 'recv-token',
      invitedByGithubUserId: OUTSIDER.githubUserId,
      status: 'pending',
      maxUses: null,
      usedCount: 0,
      expiresAt: null,
      createdAt: new Date(),
    });
    const app = await build(repositories);
    const cookie = await login(app, OWNER);

    const res = await app.inject({
      method: 'GET',
      url: '/v1/invites/received',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const list = res.json().invites;
    expect(list).toHaveLength(1);
    expect(list[0].orgId).toBe(OTHER);
    expect(list[0].token).toBe('recv-token');
  });

  it('an email invite sends the email with the accept link', async () => {
    const sent: { to: string; acceptUrl: string; role: string }[] = [];
    const app = await buildApp({
      config: testConfig,
      deps: {
        repositories: makeFakes().repositories,
        email: {
          async sendInvite(e) {
            sent.push(e);
          },
        },
      },
    });
    app.post('/__test__/login', async (request) => {
      request.session.user = JSON.parse(request.headers['x-test-user'] as string);
      return { ok: true };
    });
    await app.ready();
    openApp = app;
    const cookie = await login(app, OWNER);

    const res = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/active/invites',
      headers: { cookie },
      payload: { role: 'member', kind: 'email', email: 'new@example.com' },
    });
    expect(res.statusCode).toBe(201);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('new@example.com');
    expect(sent[0]!.role).toBe('member');
    // The email carries the accept link for the just-minted token.
    expect(sent[0]!.acceptUrl).toContain(res.json().token);
  });

  it('no invite can grant owner (link or email) → 400', async () => {
    const app = await build(makeFakes().repositories);
    const cookie = await login(app, OWNER);
    const link = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/active/invites',
      headers: { cookie },
      payload: { role: 'owner', kind: 'link' },
    });
    expect(link.statusCode).toBe(400);
    const email = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/active/invites',
      headers: { cookie },
      payload: { role: 'owner', kind: 'email', email: 'boss@example.com' },
    });
    expect(email.statusCode).toBe(400);
  });

  it('inviting an email that already belongs to a member → 409', async () => {
    const app = await build(
      makeFakes({
        members: [
          { orgId: ORG, githubUserId: OWNER.githubUserId, githubLogin: 'owner', role: 'owner' },
          {
            orgId: ORG,
            githubUserId: VIEWER.githubUserId,
            githubLogin: 'viewer',
            role: 'viewer',
            email: 'Dev@Example.com',
          },
        ],
      }).repositories,
    );
    const cookie = await login(app, OWNER);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/active/invites',
      headers: { cookie },
      // Case-insensitive match against the existing member's email.
      payload: { role: 'member', kind: 'email', email: 'dev@example.com' },
    });
    expect(res.statusCode).toBe(409);
  });

  it('a duplicate pending invite for the same email → 409', async () => {
    const app = await build(makeFakes().repositories);
    const cookie = await login(app, OWNER);
    const payload = { role: 'member', kind: 'email', email: 'Newbie@Example.com' };
    const first = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/active/invites',
      headers: { cookie },
      payload,
    });
    expect(first.statusCode).toBe(201);
    // Second invite to the same address (case-insensitive) is rejected.
    const second = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/active/invites',
      headers: { cookie },
      payload: { ...payload, email: 'newbie@example.com' },
    });
    expect(second.statusCode).toBe(409);
  });

  it('demoting the last owner → 409', async () => {
    const app = await build(makeFakes().repositories);
    const cookie = await login(app, OWNER);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/active/members/${OWNER.githubUserId}`,
      headers: { cookie },
      payload: { role: 'member' },
    });
    expect(res.statusCode).toBe(409);
  });

  it('seats are unlimited: a workspace with members still invites', async () => {
    const app = await build(makeFakes().repositories);
    const cookie = await login(app, OWNER); // ORG already has 2 members
    const res = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/active/invites',
      headers: { cookie },
      payload: { role: 'member', kind: 'email', email: 'newbie@example.com' },
    });
    expect(res.statusCode).toBe(201);
  });

  it('workspace settings rename the workspace', async () => {
    const { repositories } = makeFakes();
    const app = await build(repositories);
    const cookie = await login(app, OWNER);
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/workspaces/active',
      headers: { cookie },
      payload: { name: 'Renamed' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe('Renamed');
    expect(res.json()).not.toHaveProperty('plan');
  });

  it('self-leave of the active workspace re-points the session to another membership', async () => {
    // BOTH belongs to ORG (member) and OTHER (viewer); ORG keeps OWNER as owner.
    const BOTH = {
      userId: randomUUID(),
      orgId: ORG,
      role: 'member' as const,
      githubUserId: 55,
      githubLogin: 'both',
      githubLogins: ['both'],
    };
    const { repositories } = makeFakes({
      members: [
        { orgId: ORG, githubUserId: OWNER.githubUserId, githubLogin: 'owner', role: 'owner' },
        { orgId: ORG, githubUserId: BOTH.githubUserId, githubLogin: 'both', role: 'member' },
        { orgId: OTHER, githubUserId: BOTH.githubUserId, githubLogin: 'both', role: 'viewer' },
      ],
    });
    const app = await build(repositories);
    const cookie = await login(app, BOTH);

    const leave = await app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/active/members/${BOTH.githubUserId}`,
      headers: { cookie },
    });
    expect(leave.statusCode).toBe(204);

    // Session now scoped to OTHER (where BOTH is a viewer) — a follow-up read is
    // authorized, not 403. If the session hadn't re-pointed, it would 403.
    const after = await app.inject({
      method: 'GET',
      url: '/v1/workspaces/active/members',
      headers: { cookie },
    });
    expect(after.statusCode).toBe(200);
    expect(after.json().members.map((m: { githubUserId: number }) => m.githubUserId)).toEqual([55]);
  });

  it('accepting an email invite binds to the session identity and makes it active', async () => {
    const { repositories, members } = makeFakes();
    const app = await build(repositories);
    // Owner mints an email invite; the token is the credential.
    const ownerCookie = await login(app, OWNER);
    const created = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/active/invites',
      headers: { cookie: ownerCookie },
      payload: { role: 'member', kind: 'email', email: 'newbie@example.com' },
    });
    const token = created.json().token as string;

    // A different session (githubUserId 44, login "newbie") accepts it.
    const newbie = {
      userId: randomUUID(),
      orgId: OTHER,
      role: 'owner',
      githubUserId: 44,
      githubLogin: 'newbie',
      githubLogins: ['newbie'],
    };
    const newbieCookie = await login(app, newbie);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/invites/${token}/accept`,
      headers: { cookie: newbieCookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(ORG);
    expect(res.json().role).toBe('member');
    // Membership landed on the SESSION's github id (44), not any request-supplied id.
    expect(
      members.some((m) => m.orgId === ORG && m.githubUserId === 44 && m.role === 'member'),
    ).toBe(true);
  });

  it('a refused invite gets copy for its reason', async () => {
    const { repositories } = makeFakes();
    const app = await build(repositories);
    const cookie = await login(app, OWNER);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/invites/no-such-token/accept',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe(
      "This invite link isn't valid. Ask a workspace owner for a new one.",
    );
  });

  it('a database failure on accept goes to the error handler (500), not a 400 with its text', async () => {
    const { repositories } = makeFakes();
    const app = await build(repositories);
    const cookie = await login(app, OWNER);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/invites/db-down/accept',
      headers: { cookie },
    });
    // The handler hides the message in production (and reports it to Sentry).
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe('Internal Server Error');
  });
});

describe('workspaces — creating and deleting', () => {
  /** OWNER's personal workspace (created by them), and someone else's. */
  const personal = (): O[] => [
    { id: ORG, name: 'Mine', githubLogin: 'owner', createdBy: OWNER.githubUserId },
    { id: OTHER, name: 'Other', githubLogin: null, createdBy: 999 },
  ];
  const create = (app: FastifyInstance, cookie: string, name = 'Team') =>
    app.inject({ method: 'POST', url: '/v1/workspaces', headers: { cookie }, payload: { name } });

  it('an account creates as many workspaces as it likes; the list has no allowance', async () => {
    const fakes = makeFakes({ orgs: personal() });
    const app = await build(fakes.repositories);
    const cookie = await login(app, OWNER);
    for (let i = 1; i <= 6; i++) expect((await create(app, cookie, `T${i}`)).statusCode).toBe(201);
    const list = await app.inject({ method: 'GET', url: '/v1/workspaces', headers: { cookie } });
    expect(list.json()).not.toHaveProperty('allowance');
    expect(list.json().workspaces).toHaveLength(7);
    for (const w of list.json().workspaces) expect(w).not.toHaveProperty('plan');
  });

  it('the personal workspace can’t be deleted; a team workspace can', async () => {
    const fakes = makeFakes({ orgs: personal() });
    const app = await build(fakes.repositories);
    const cookie = await login(app, OWNER);
    const refused = await app.inject({
      method: 'DELETE',
      url: '/v1/workspaces/active',
      headers: { cookie },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'personal_workspace' });
    expect(fakes.orgs.some((o) => o.id === ORG)).toBe(true);

    const team = await create(app, cookie, 'Platform');
    expect(team.statusCode).toBe(201);
    const deleted = await app.inject({
      method: 'DELETE',
      url: '/v1/workspaces/active',
      headers: { cookie },
    });
    expect(deleted.statusCode).toBe(204);
    expect(fakes.orgs.some((o) => o.id === team.json().id)).toBe(false);
  });

  it('a new workspace makes the caller its owner and the active workspace', async () => {
    const fakes = makeFakes({ orgs: personal() });
    const app = await build(fakes.repositories);
    const cookie = await login(app, OWNER);
    const res = await create(app, cookie, 'Platform');
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: 'Platform', role: 'owner' });
    expect(
      fakes.members.find((m) => m.orgId === res.json().id && m.githubUserId === OWNER.githubUserId),
    ).toMatchObject({ role: 'owner' });
  });
});

describe('workspaces — invitations you received, and the activity log', () => {
  const INVITEE = {
    userId: randomUUID(),
    orgId: OTHER,
    role: 'owner' as const,
    githubUserId: 33,
    githubLogin: 'outsider',
    githubLogins: ['outsider'],
    email: 'outsider@example.com',
    verifiedEmails: ['outsider@example.com'],
  };

  async function inviteOutsider(app: FastifyInstance, invitedEmail = 'outsider@example.com') {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/active/invites',
      headers: { cookie: await login(app, OWNER) },
      payload: { kind: 'email', email: invitedEmail, role: 'member' },
    });
    expect(res.statusCode).toBe(201);
    return res.json().token as string;
  }

  it('previews who invited you, and whether this account can accept it', async () => {
    const fakes = makeFakes();
    const app = await build(fakes.repositories);
    const token = await inviteOutsider(app);
    const cookie = await login(app, INVITEE);
    const ok = await app.inject({
      method: 'GET',
      url: `/v1/invites/${token}`,
      headers: { cookie },
    });
    expect(ok.json()).toMatchObject({
      orgName: 'Acme',
      invitedBy: 'owner',
      alreadyMember: false,
      emailMismatch: false,
    });

    const other = await inviteOutsider(app, 'someone-else@example.com');
    const mismatch = await app.inject({
      method: 'GET',
      url: `/v1/invites/${other}`,
      headers: { cookie },
    });
    expect(mismatch.json().emailMismatch).toBe(true);
  });

  it('an expired invite previews as expired, not as joinable', async () => {
    const fakes = makeFakes();
    const app = await build(fakes.repositories);
    const token = await inviteOutsider(app);
    const inv = fakes.invites.find((i) => i.token === token)!;
    inv.expiresAt = new Date(Date.now() - 1000);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/invites/${token}`,
      headers: { cookie: await login(app, INVITEE) },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/expired/);
  });

  it('declining removes it from your received list; someone else can’t decline it', async () => {
    const fakes = makeFakes();
    const app = await build(fakes.repositories);
    const token = await inviteOutsider(app);
    const stranger = await app.inject({
      method: 'POST',
      url: `/v1/invites/${token}/decline`,
      headers: { cookie: await login(app, VIEWER) },
    });
    expect(stranger.statusCode).toBe(404);
    const cookie = await login(app, INVITEE);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/invites/${token}/decline`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);
    expect(fakes.invites.find((i) => i.token === token)?.status).toBe('declined');
  });

  it('records role changes, removals and invites in the workspace log', async () => {
    const fakes = makeFakes();
    const events: Array<{ orgId: string; action: string; subjectLabel: string | null }> = [];
    (fakes.repositories as { audit?: unknown }).audit = {
      async record(orgId: string, e: { action: string; subjectLabel: string | null }) {
        events.push({ orgId, action: e.action, subjectLabel: e.subjectLabel });
      },
      async list() {
        return { events: [], nextCursor: null };
      },
    };
    const app = await build(fakes.repositories);
    const cookie = await login(app, OWNER);
    await app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/active/members/${VIEWER.githubUserId}`,
      headers: { cookie },
      payload: { role: 'member' },
    });
    await inviteOutsider(app);
    await app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/active/members/${VIEWER.githubUserId}`,
      headers: { cookie },
    });
    expect(events).toEqual([
      { orgId: ORG, action: 'member.role_changed', subjectLabel: 'viewer' },
      { orgId: ORG, action: 'invite.created', subjectLabel: 'outsider@example.com' },
      { orgId: ORG, action: 'member.removed', subjectLabel: 'viewer' },
    ]);
  });
});
