import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import type { ApiKey, CreateApiKeyInput, Embedder } from '@repo/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { Repositories } from '../plugins/db.js';

const testConfig = loadConfig({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
});

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';

const USER_A = {
  userId: randomUUID(),
  orgId: ORG_A,
  role: 'owner' as const,
  githubUserId: 4242,
  githubLogin: 'octocat',
  githubLogins: ['octocat'],
};

/** A member and a viewer of every workspace (the fake memberships below). */
const MEMBER = {
  ...USER_A,
  userId: randomUUID(),
  role: 'member' as const,
  githubUserId: 5151,
  githubLogin: 'mona',
  githubLogins: ['mona'],
};
const VIEWER = {
  ...USER_A,
  userId: randomUUID(),
  role: 'viewer' as const,
  githubUserId: 6161,
  githubLogin: 'hubot',
  githubLogins: ['hubot'],
};

/** A fixed-vector embedder so the search route runs with no network. */
const fakeEmbedder: Embedder = {
  dimension: 3,
  async embed(req) {
    return {
      embeddings: req.texts.map(() => [0.1, 0.2, 0.3]),
      model: 'fake',
      inputTokens: 1,
      costUsd: 0,
    };
  },
};

/**
 * In-memory ApiKeyRepository mirroring the Pg* contract: org-scoped CRUD plus the
 * global hash lookup the search auth path uses. Keeps the store on the closure so
 * tests can assert what was persisted (only a hash, never the raw key).
 */
function makeFakes() {
  const store: ApiKey[] = [];
  // github user id → role in every workspace; deleting one removes them.
  const roles = new Map<number, 'owner' | 'member' | 'viewer'>([
    [USER_A.githubUserId, 'owner'],
    [MEMBER.githubUserId, 'member'],
    [VIEWER.githubUserId, 'viewer'],
  ]);

  const apiKeys = {
    async create(input: CreateApiKeyInput): Promise<ApiKey> {
      const key: ApiKey = {
        id: randomUUID(),
        orgId: input.orgId,
        name: input.name,
        prefix: input.prefix,
        hashedKey: input.hashedKey,
        createdAt: new Date(),
        lastUsedAt: null,
        revokedAt: null,
        createdByGithubUserId: input.createdBy?.githubUserId ?? null,
        createdByLogin: input.createdBy?.login ?? null,
      };
      store.push(key);
      return key;
    },
    async findById(orgId: string, id: string): Promise<ApiKey | null> {
      return store.find((k) => k.orgId === orgId && k.id === id) ?? null;
    },
    async listByOrg(orgId: string): Promise<ApiKey[]> {
      return store.filter((k) => k.orgId === orgId);
    },
    // Mirrors `api_key_by_hash`: live keys only, and only while their creator
    // is still a member. Stamps last use like the Pg repository.
    async findByHashedKey(hashedKey: string): Promise<ApiKey | null> {
      const key = store.find((k) => k.hashedKey === hashedKey && !k.revokedAt);
      if (!key) return null;
      if (key.createdByGithubUserId !== null && !roles.has(key.createdByGithubUserId)) return null;
      key.lastUsedAt = new Date();
      return key;
    },
    async revoke(orgId: string, id: string): Promise<void> {
      const k = store.find((x) => x.orgId === orgId && x.id === id);
      if (k) k.revokedAt = new Date();
    },
  };

  const decisions = {
    async search() {
      return [];
    },
  };

  const repositories = {
    apiKeys,
    decisions,
    orgs: {},
    users: {},
    // Each fake user holds the same role in whatever workspace it's scoped to
    // (these tests exercise key scoping and roles, not membership itself).
    memberships: {
      async findForUser(orgId: string, githubUserId: number) {
        const role = roles.get(githubUserId);
        return role
          ? { id: randomUUID(), orgId, githubUserId, githubLogin: 'x', role, createdAt: new Date() }
          : null;
      },
    },
    invites: {},
    repos: {},
    findings: {},
    indexState: {},
  } as unknown as Repositories;

  return { repositories, store, roles };
}

let openApp: FastifyInstance | null = null;

afterEach(async () => {
  if (openApp) {
    await openApp.close();
    openApp = null;
  }
});

async function buildTestApp(repositories: Repositories): Promise<FastifyInstance> {
  const app = await buildApp({
    config: testConfig,
    deps: { repositories, embedder: fakeEmbedder },
  });
  app.post('/__test__/login', async (request) => {
    request.session.user = JSON.parse(request.headers['x-test-user'] as string);
    return { ok: true };
  });
  await app.ready();
  openApp = app;
  return app;
}

async function login(app: FastifyInstance, user = USER_A): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/__test__/login',
    headers: { 'x-test-user': JSON.stringify(user) },
  });
  const cookie = res.cookies.find((c) => c.name === 'tently_session');
  if (!cookie) throw new Error('no session cookie set');
  return `${cookie.name}=${cookie.value}`;
}

describe('POST /v1/keys', () => {
  it('401 without a session', async () => {
    const { repositories } = makeFakes();
    const app = await buildTestApp(repositories);
    const res = await app.inject({ method: 'POST', url: '/v1/keys', payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it('returns the raw key once and stores only its hash', async () => {
    const { repositories, store } = makeFakes();
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { cookie },
      payload: { name: 'ci' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.name).toBe('ci');
    expect(typeof body.key).toBe('string');
    expect(body.key).toMatch(/^tently_[0-9a-f]{64}$/);

    // Exactly one key persisted, under the caller's org, with only the hash.
    expect(store).toHaveLength(1);
    expect(store[0]!.orgId).toBe(ORG_A);
    // The stored hash is the SHA-256 of the raw key the search route looks up.
    const expectedHash = createHash('sha256').update(body.key).digest('hex');
    expect(store[0]!.hashedKey).toBe(expectedHash);
    // The raw key itself is never persisted in any field.
    expect(store[0]!.hashedKey).not.toBe(body.key);
    expect(store[0]!.prefix).toBe(body.key.slice(-4));
  });

  it("defaults the name to 'default' when omitted", async () => {
    const { repositories } = makeFakes();
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { cookie },
      payload: {},
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().name).toBe('default');
  });

  it('mints a key that authenticates against the search route', async () => {
    const { repositories } = makeFakes();
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const created = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { cookie },
      payload: {},
    });
    const rawKey = created.json().key as string;

    const search = await app.inject({
      method: 'POST',
      url: '/v1/decisions/search',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { query: 'anything' },
    });
    expect(search.statusCode).toBe(200);
  });
});

describe('GET /v1/keys', () => {
  it('lists org keys without leaking the raw key or hash', async () => {
    const { repositories } = makeFakes();
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const created = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { cookie },
      payload: { name: 'ci' },
    });
    const rawKey = created.json().key as string;

    const res = await app.inject({ method: 'GET', url: '/v1/keys', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const { keys } = res.json();
    expect(keys).toHaveLength(1);
    const [k] = keys;
    expect(k.name).toBe('ci');
    expect(k.lastFour).toBe(rawKey.slice(-4));
    expect(k.revokedAt).toBeNull();
    // No secret material is exposed in the list view.
    expect(JSON.stringify(k)).not.toContain(rawKey);
    expect(k).not.toHaveProperty('key');
    expect(k).not.toHaveProperty('hashedKey');
    expect(k).not.toHaveProperty('hashed_key');
  });

  it('is org-scoped: another org’s keys never appear', async () => {
    const { repositories } = makeFakes();
    const app = await buildTestApp(repositories);
    // Create a key as ORG_B.
    const cookieB = await login(app, { ...USER_A, orgId: ORG_B });
    await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { cookie: cookieB },
      payload: {},
    });
    // ORG_A sees none of them.
    const cookieA = await login(app, USER_A);
    const res = await app.inject({ method: 'GET', url: '/v1/keys', headers: { cookie: cookieA } });
    expect(res.json().keys).toHaveLength(0);
  });
});

describe('DELETE /v1/keys/:id', () => {
  it('revokes a key so it fails auth, returning 204', async () => {
    const { repositories } = makeFakes();
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const created = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { cookie },
      payload: {},
    });
    const { id, key: rawKey } = created.json();

    // Works before revocation.
    const before = await app.inject({
      method: 'POST',
      url: '/v1/decisions/search',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { query: 'x' },
    });
    expect(before.statusCode).toBe(200);

    const del = await app.inject({ method: 'DELETE', url: `/v1/keys/${id}`, headers: { cookie } });
    expect(del.statusCode).toBe(204);

    // Rejected after revocation.
    const after = await app.inject({
      method: 'POST',
      url: '/v1/decisions/search',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { query: 'x' },
    });
    expect(after.statusCode).toBe(401);
  });

  it('404 for a key in another org (never revokes it)', async () => {
    const { repositories, store } = makeFakes();
    const app = await buildTestApp(repositories);
    // Key belongs to ORG_B.
    const cookieB = await login(app, { ...USER_A, orgId: ORG_B });
    const created = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { cookie: cookieB },
      payload: {},
    });
    const { id } = created.json();

    // ORG_A cannot see or revoke it.
    const cookieA = await login(app, USER_A);
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/keys/${id}`,
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(404);
    expect(store.find((k) => k.id === id)?.revokedAt).toBeNull();
  });

  it('401 without a session', async () => {
    const { repositories } = makeFakes();
    const app = await buildTestApp(repositories);
    const res = await app.inject({ method: 'DELETE', url: `/v1/keys/${randomUUID()}` });
    expect(res.statusCode).toBe(401);
  });
});

describe('API keys by role', () => {
  async function mint(app: FastifyInstance, cookie: string, name: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { cookie },
      payload: { name },
    });
    return res;
  }

  it('lets a member mint a key, recording them as its creator', async () => {
    const { repositories, store } = makeFakes();
    const app = await buildTestApp(repositories);
    const res = await mint(app, await login(app, MEMBER), 'laptop');
    expect(res.statusCode).toBe(201);
    expect(store[0]!.createdByGithubUserId).toBe(MEMBER.githubUserId);
    expect(store[0]!.createdByLogin).toBe('mona');
  });

  it('refuses a viewer (403) and stores nothing', async () => {
    const { repositories, store } = makeFakes();
    const app = await buildTestApp(repositories);
    const res = await mint(app, await login(app, VIEWER), 'laptop');
    expect(res.statusCode).toBe(403);
    expect(store).toHaveLength(0);
  });

  it('lists every key for an owner, only their own for a member, none for a viewer', async () => {
    const { repositories } = makeFakes();
    const app = await buildTestApp(repositories);
    const owner = await login(app, USER_A);
    const member = await login(app, MEMBER);
    await mint(app, owner, 'ci');
    await mint(app, member, 'laptop');

    const list = async (cookie: string) =>
      (await app.inject({ method: 'GET', url: '/v1/keys', headers: { cookie } })).json().keys as {
        name: string;
        createdByLogin: string | null;
      }[];

    const ownerView = await list(owner);
    expect(ownerView.map((k) => k.name).sort()).toEqual(['ci', 'laptop']);
    expect(ownerView.find((k) => k.name === 'laptop')?.createdByLogin).toBe('mona');
    expect((await list(member)).map((k) => k.name)).toEqual(['laptop']);
    expect(await list(await login(app, VIEWER))).toEqual([]);
  });

  it('surfaces when a key was last used', async () => {
    const { repositories } = makeFakes();
    const app = await buildTestApp(repositories);
    const cookie = await login(app, MEMBER);
    const rawKey = (await mint(app, cookie, 'laptop')).json().key as string;

    const before = await app.inject({ method: 'GET', url: '/v1/keys', headers: { cookie } });
    expect(before.json().keys[0].lastUsedAt).toBeNull();

    await app.inject({
      method: 'POST',
      url: '/v1/decisions/search',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { query: 'x' },
    });
    const after = await app.inject({ method: 'GET', url: '/v1/keys', headers: { cookie } });
    expect(after.json().keys[0].lastUsedAt).toEqual(expect.any(String));
  });

  it('lets a member revoke their own key but not someone else’s', async () => {
    const { repositories, store } = makeFakes();
    const app = await buildTestApp(repositories);
    const owner = await login(app, USER_A);
    const member = await login(app, MEMBER);
    const ownerKey = (await mint(app, owner, 'ci')).json().id as string;
    const memberKey = (await mint(app, member, 'laptop')).json().id as string;

    const other = await app.inject({
      method: 'DELETE',
      url: `/v1/keys/${ownerKey}`,
      headers: { cookie: member },
    });
    expect(other.statusCode).toBe(403);
    expect(store.find((k) => k.id === ownerKey)?.revokedAt).toBeNull();

    const own = await app.inject({
      method: 'DELETE',
      url: `/v1/keys/${memberKey}`,
      headers: { cookie: member },
    });
    expect(own.statusCode).toBe(204);
    expect(store.find((k) => k.id === memberKey)?.revokedAt).toEqual(expect.any(Date));
  });

  it('keeps a key with no recorded creator owner-only', async () => {
    const { repositories, store } = makeFakes();
    const app = await buildTestApp(repositories);
    // A key minted before creators were recorded.
    const legacy = await repositories.apiKeys.create({
      orgId: ORG_A,
      name: 'old',
      prefix: 'ab12',
      hashedKey: 'legacy-hash',
    });

    const member = await login(app, MEMBER);
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/keys/${legacy.id}`,
      headers: { cookie: member },
    });
    expect(res.statusCode).toBe(403);

    const owner = await login(app, USER_A);
    const byOwner = await app.inject({
      method: 'DELETE',
      url: `/v1/keys/${legacy.id}`,
      headers: { cookie: owner },
    });
    expect(byOwner.statusCode).toBe(204);
    expect(store[0]!.revokedAt).toEqual(expect.any(Date));
  });

  it('lets an owner revoke a member’s key', async () => {
    const { repositories, store } = makeFakes();
    const app = await buildTestApp(repositories);
    const memberKey = (await mint(app, await login(app, MEMBER), 'laptop')).json().id as string;
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/keys/${memberKey}`,
      headers: { cookie: await login(app, USER_A) },
    });
    expect(res.statusCode).toBe(204);
    expect(store[0]!.revokedAt).toEqual(expect.any(Date));
  });

  it('a removed member’s key stops authenticating', async () => {
    const { repositories, roles } = makeFakes();
    const app = await buildTestApp(repositories);
    const rawKey = (await mint(app, await login(app, MEMBER), 'laptop')).json().key as string;
    const search = () =>
      app.inject({
        method: 'POST',
        url: '/v1/decisions/search',
        headers: { authorization: `Bearer ${rawKey}` },
        payload: { query: 'x' },
      });

    expect((await search()).statusCode).toBe(200);
    roles.delete(MEMBER.githubUserId);
    expect((await search()).statusCode).toBe(401);
  });
});
