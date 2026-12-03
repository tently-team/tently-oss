import type { Role } from '@repo/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { LAST_WORKSPACE_COOKIE } from '../lib/last-workspace.js';
import type { Repositories } from '../plugins/db.js';

// GitHub itself is out of the picture: these cover what the callback decides.
let exchangeFails = false;
vi.mock('../auth/github-oauth.js', () => ({
  buildAuthorizeUrl: (_config: unknown, state: string) =>
    `https://github.test/authorize?state=${state}`,
  exchangeCodeForToken: async () => {
    if (exchangeFails) throw new Error('bad_verification_code');
    return 'token';
  },
  fetchGithubUser: async () => ({ id: 42, login: 'octo', name: 'Octo', email: 'o@example.com' }),
  fetchGithubPrimaryEmail: async () => 'o@example.com',
  fetchGithubVerifiedEmails: async () => ['o@example.com'],
  fetchGithubOrgs: async () => [],
}));
vi.mock('../auth/access.js', () => ({ checkAccess: async () => 'ok' }));
vi.mock('../auth/provisioning.js', () => ({
  provisionUser: async () => ({
    orgId: PERSONAL,
    user: { id: '00000000-0000-0000-0000-0000000000aa', githubUserId: 42, githubLogin: 'octo' },
    firstWorkspace: false,
  }),
}));

const PERSONAL = '00000000-0000-0000-0000-00000000000a';
const TEAM = '00000000-0000-0000-0000-00000000000b';
const ELSEWHERE = '00000000-0000-0000-0000-00000000000c';
const WEB = 'https://app.tently.test';

const config = loadConfig({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
  GITHUB_OAUTH_CLIENT_ID: 'id',
  GITHUB_OAUTH_CLIENT_SECRET: 'secret',
  WEB_ORIGIN: WEB,
});

/** octo is owner of their personal workspace and a member of TEAM. */
const MEMBERSHIPS: Record<string, Role> = { [PERSONAL]: 'owner', [TEAM]: 'member' };

let openApp: FastifyInstance | null = null;
afterEach(async () => {
  await openApp?.close();
  openApp = null;
});

async function setup() {
  const repositories = {
    memberships: {
      async findForUser(orgId: string, githubUserId: number) {
        const role = githubUserId === 42 ? MEMBERSHIPS[orgId] : undefined;
        return role ? { orgId, githubUserId, githubLogin: 'octo', role } : null;
      },
    },
  } as unknown as Repositories;
  const app = await buildApp({ config, deps: { repositories } });
  app.get('/__test__/whoami', async (request) => request.session.user ?? null);
  await app.ready();
  openApp = app;
  return app;
}

/** Start a sign-in, as the browser would: the session cookie and the state. */
async function begin(app: FastifyInstance, next = '/repos') {
  const res = await app.inject({ method: 'GET', url: `/v1/auth/github?next=${next}` });
  const state = new URL(res.headers.location as string).searchParams.get('state') as string;
  const session = res.cookies.find((c) => c.name === 'tently_session');
  return { state, cookie: `${session?.name}=${session?.value}` };
}

describe('GET /v1/auth/github/callback', () => {
  it('a cancelled sign-in lands on the login page with a message, keeping next', async () => {
    const app = await setup();
    const { state, cookie } = await begin(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/auth/github/callback?error=access_denied&state=${state}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${WEB}/login?error=oauth_cancelled&next=%2Frepos`);
  });

  it('a stale state lands on the login page instead of raw JSON', async () => {
    const app = await setup();
    const { cookie } = await begin(app);
    const res = await app.inject({
      method: 'GET',
      url: '/v1/auth/github/callback?code=abc&state=not-it',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${WEB}/login?error=oauth_state&next=%2Frepos`);
  });

  it('a failed token exchange lands on the login page, not raw JSON', async () => {
    const app = await setup();
    const { state, cookie } = await begin(app);
    exchangeFails = true;
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/v1/auth/github/callback?code=stale&state=${state}`,
        headers: { cookie },
      });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe(`${WEB}/login?error=oauth_failed&next=%2Frepos`);
    } finally {
      exchangeFails = false;
    }
  });

  it('lands in the workspace this browser last used, when still a member', async () => {
    const app = await setup();
    const { state, cookie } = await begin(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/auth/github/callback?code=abc&state=${state}`,
      headers: { cookie: `${cookie}; ${LAST_WORKSPACE_COOKIE}=${TEAM}` },
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${WEB}/repos`);
    const session = res.cookies.find((c) => c.name === 'tently_session');
    const me = await app.inject({
      method: 'GET',
      url: '/__test__/whoami',
      headers: { cookie: `${session?.name}=${session?.value}` },
    });
    expect(me.json()).toMatchObject({ orgId: TEAM, role: 'member' });
    expect(res.cookies.find((c) => c.name === LAST_WORKSPACE_COOKIE)?.value).toBe(TEAM);
  });

  it('falls back to the personal workspace when the remembered one is not theirs', async () => {
    const app = await setup();
    const { state, cookie } = await begin(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/auth/github/callback?code=abc&state=${state}`,
      headers: { cookie: `${cookie}; ${LAST_WORKSPACE_COOKIE}=${ELSEWHERE}` },
    });
    const session = res.cookies.find((c) => c.name === 'tently_session');
    const me = await app.inject({
      method: 'GET',
      url: '/__test__/whoami',
      headers: { cookie: `${session?.name}=${session?.value}` },
    });
    expect(me.json()).toMatchObject({ orgId: PERSONAL, role: 'owner' });
  });
});
