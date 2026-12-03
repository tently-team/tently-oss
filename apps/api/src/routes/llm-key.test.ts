import { randomBytes, randomUUID } from 'node:crypto';
import type { OrgLlmKey, Role, UpsertOrgLlmKeyInput } from '@repo/core';
import { AesGcmSecretCipher } from '@repo/db';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { type LlmKeyValidator, createOpenRouterKeyValidator } from '../lib/openrouter-key.js';
import type { Repositories } from '../plugins/db.js';

const testConfig = loadConfig({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
});

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
const VALID_KEY = 'sk-or-v1-0123456789abcdefWXYZ';

const cipher = new AesGcmSecretCipher(randomBytes(32));

function sessionUser(orgId: string, githubUserId: number) {
  return {
    userId: randomUUID(),
    orgId,
    role: 'owner' as const,
    githubUserId,
    githubLogin: `user-${githubUserId}`,
    githubLogins: [`user-${githubUserId}`],
  };
}

/** githubUserId → role in every workspace. Anyone else is a non-member. */
const ROLES: Record<number, Role> = { 1: 'owner', 2: 'member', 3: 'viewer' };

function makeFakes() {
  const store = new Map<string, OrgLlmKey>();
  const llmKeys = {
    async get(orgId: string) {
      return store.get(orgId) ?? null;
    },
    async upsert(input: UpsertOrgLlmKeyInput) {
      const prev = store.get(input.orgId);
      const now = new Date();
      const row: OrgLlmKey = { ...input, createdAt: prev?.createdAt ?? now, updatedAt: now };
      store.set(input.orgId, row);
      return row;
    },
    async remove(orgId: string) {
      store.delete(orgId);
    },
  };
  const repositories = {
    llmKeys,
    memberships: {
      async findForUser(orgId: string, githubUserId: number) {
        const role = ROLES[githubUserId];
        return role
          ? { id: randomUUID(), orgId, githubUserId, githubLogin: 'x', role, createdAt: new Date() }
          : null;
      },
    },
  } as unknown as Repositories;
  return { repositories, store };
}

let openApp: FastifyInstance | null = null;
afterEach(async () => {
  if (openApp) {
    await openApp.close();
    openApp = null;
  }
});

async function buildTestApp(opts: {
  repositories: Repositories;
  cipher?: AesGcmSecretCipher | null;
  validateLlmKey?: LlmKeyValidator;
}): Promise<FastifyInstance> {
  const app = await buildApp({
    config: testConfig,
    deps: {
      repositories: opts.repositories,
      secretCipher: opts.cipher === undefined ? cipher : opts.cipher,
      validateLlmKey: opts.validateLlmKey ?? (async () => ({ ok: true })),
      getModel: () => {
        throw new Error('not used');
      },
    },
  });
  app.post('/__test__/login', async (request) => {
    request.session.user = JSON.parse(request.headers['x-test-user'] as string);
    return { ok: true };
  });
  await app.ready();
  openApp = app;
  return app;
}

async function login(app: FastifyInstance, githubUserId = 1, orgId = ORG_A): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/__test__/login',
    headers: { 'x-test-user': JSON.stringify(sessionUser(orgId, githubUserId)) },
  });
  const cookie = res.cookies.find((c) => c.name === 'tently_session');
  if (!cookie) throw new Error('no session cookie set');
  return `${cookie.name}=${cookie.value}`;
}

const URL = '/v1/workspaces/active/llm-key';

describe('GET /v1/workspaces/active/llm-key', () => {
  it('401 without a session', async () => {
    const app = await buildTestApp(makeFakes());
    expect((await app.inject({ method: 'GET', url: URL })).statusCode).toBe(401);
  });

  it('403 for a non-member', async () => {
    const app = await buildTestApp(makeFakes());
    const cookie = await login(app, 99);
    expect((await app.inject({ method: 'GET', url: URL, headers: { cookie } })).statusCode).toBe(
      403,
    );
  });

  it('reports unconfigured to a viewer when no key is stored', async () => {
    const app = await buildTestApp(makeFakes());
    const cookie = await login(app, 3);
    const res = await app.inject({ method: 'GET', url: URL, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      configured: false,
      provider: null,
      lastFour: null,
      updatedAt: null,
    });
  });

  it('503 when LLM_KEY_ENCRYPTION_KEY is not configured', async () => {
    const app = await buildTestApp({ ...makeFakes(), cipher: null });
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: URL, headers: { cookie } });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toMatch(/BYOK is not configured/);
  });
});

describe('PUT /v1/workspaces/active/llm-key', () => {
  it('stores an encrypted key and returns only non-secret status', async () => {
    const fakes = makeFakes();
    const validate = vi.fn<LlmKeyValidator>(async () => ({ ok: true }));
    const app = await buildTestApp({ ...fakes, validateLlmKey: validate });
    const cookie = await login(app);

    const res = await app.inject({
      method: 'PUT',
      url: URL,
      headers: { cookie },
      payload: { apiKey: VALID_KEY },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      configured: true,
      provider: 'openrouter',
      lastFour: 'WXYZ',
    });
    expect(res.body).not.toContain(VALID_KEY);
    expect(validate).toHaveBeenCalledWith(VALID_KEY);

    const row = fakes.store.get(ORG_A)!;
    expect(row.encryptedKey).not.toContain(VALID_KEY);
    expect(cipher.decrypt(row.encryptedKey)).toBe(VALID_KEY);
    expect(row.createdByGithubUserId).toBe(1);
    // Scoped to the caller's workspace only.
    expect(fakes.store.has(ORG_B)).toBe(false);

    const status = await app.inject({ method: 'GET', url: URL, headers: { cookie } });
    expect(status.json()).toMatchObject({ configured: true, lastFour: 'WXYZ' });
  });

  it('403 for a member (owner only)', async () => {
    const fakes = makeFakes();
    const app = await buildTestApp(fakes);
    const cookie = await login(app, 2);
    const res = await app.inject({
      method: 'PUT',
      url: URL,
      headers: { cookie },
      payload: { apiKey: VALID_KEY },
    });
    expect(res.statusCode).toBe(403);
    expect(fakes.store.size).toBe(0);
  });

  it('400 for a key that is not shaped like an OpenRouter key', async () => {
    const validate = vi.fn<LlmKeyValidator>(async () => ({ ok: true }));
    const app = await buildTestApp({ ...makeFakes(), validateLlmKey: validate });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PUT',
      url: URL,
      headers: { cookie },
      payload: { apiKey: 'sk-ant-api03-nope-nope-nope' },
    });
    expect(res.statusCode).toBe(400);
    expect(validate).not.toHaveBeenCalled();
  });

  it('400 when OpenRouter rejects the key, and nothing is stored', async () => {
    const fakes = makeFakes();
    const app = await buildTestApp({
      ...fakes,
      validateLlmKey: async () => ({ ok: false, reason: 'invalid' }),
    });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PUT',
      url: URL,
      headers: { cookie },
      payload: { apiKey: VALID_KEY },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/rejected/);
    expect(fakes.store.size).toBe(0);
  });

  it('502 when OpenRouter cannot be reached', async () => {
    const app = await buildTestApp({
      ...makeFakes(),
      validateLlmKey: async () => ({ ok: false, reason: 'unreachable' }),
    });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PUT',
      url: URL,
      headers: { cookie },
      payload: { apiKey: VALID_KEY },
    });
    expect(res.statusCode).toBe(502);
  });

  it('503 when BYOK is not configured', async () => {
    const app = await buildTestApp({ ...makeFakes(), cipher: null });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PUT',
      url: URL,
      headers: { cookie },
      payload: { apiKey: VALID_KEY },
    });
    expect(res.statusCode).toBe(503);
  });
});

describe('DELETE /v1/workspaces/active/llm-key', () => {
  it("removes the caller's workspace key (owner) and leaves other workspaces alone", async () => {
    const fakes = makeFakes();
    const app = await buildTestApp(fakes);
    for (const orgId of [ORG_A, ORG_B]) {
      const cookie = await login(app, 1, orgId);
      await app.inject({
        method: 'PUT',
        url: URL,
        headers: { cookie },
        payload: { apiKey: VALID_KEY },
      });
    }
    const cookie = await login(app, 1, ORG_A);
    const res = await app.inject({ method: 'DELETE', url: URL, headers: { cookie } });
    expect(res.statusCode).toBe(204);
    expect(fakes.store.has(ORG_A)).toBe(false);
    expect(fakes.store.has(ORG_B)).toBe(true);
  });

  it('403 for a viewer', async () => {
    const app = await buildTestApp(makeFakes());
    const cookie = await login(app, 3);
    const res = await app.inject({ method: 'DELETE', url: URL, headers: { cookie } });
    expect(res.statusCode).toBe(403);
  });
});

describe('createOpenRouterKeyValidator', () => {
  const respond = (status: number) =>
    vi.fn(async () => new Response('{}', { status })) as unknown as typeof fetch;

  it('calls GET /key with the bearer token and accepts a 200', async () => {
    const fetchFn = respond(200);
    const validate = createOpenRouterKeyValidator({ fetch: fetchFn });
    expect(await validate(VALID_KEY)).toEqual({ ok: true });
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(url).toBe('https://openrouter.ai/api/v1/key');
    expect((init as RequestInit).headers).toEqual({ Authorization: `Bearer ${VALID_KEY}` });
  });

  it('maps 401 to invalid, 5xx and network errors to unreachable', async () => {
    expect(await createOpenRouterKeyValidator({ fetch: respond(401) })(VALID_KEY)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(await createOpenRouterKeyValidator({ fetch: respond(503) })(VALID_KEY)).toEqual({
      ok: false,
      reason: 'unreachable',
    });
    const failing = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await createOpenRouterKeyValidator({ fetch: failing })(VALID_KEY)).toEqual({
      ok: false,
      reason: 'unreachable',
    });
  });
});
