import { createHash } from 'node:crypto';
import type { Embedder } from '@repo/core';
import type { DecisionSearchHit, DecisionSearchQuery } from '@repo/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import type { Repositories } from './plugins/db.js';

const testConfig = loadConfig({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
});

const RAW_KEY = 'adr_live_secret';
const KEY_HASH = createHash('sha256').update(RAW_KEY).digest('hex');

/** A fake embedder that returns a fixed unit vector, no network. */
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

function makeDecisionHit(id: string, similarity: number | null): DecisionSearchHit {
  return {
    // Only the fields the route reads need to be real. `tier`/`status`/
    // `enforcement`/`scope` are among them: the MCP client renders them in every
    // bundle line, so the response schema requires them.
    decision: {
      id,
      title: `Decision ${id}`,
      rationale: `Because ${id}`,
      tier: 'MINED',
      status: 'ACTIVE',
      enforcement: 'BLOCKING',
      scope: { includePaths: ['apps/api/**'], excludePaths: [], modules: [] },
    } as DecisionSearchHit['decision'],
    similarity,
  };
}

let lastSearchQuery: DecisionSearchQuery | null;
let repoLookups: Array<{ orgId: string; fullName: string }>;
const CONNECTED_REPO_ID = '00000000-0000-0000-0000-0000000000b2';

function makeRepositories(): Repositories {
  lastSearchQuery = null;
  repoLookups = [];
  return {
    apiKeys: {
      async findByHashedKey(hash: string) {
        if (hash !== KEY_HASH) return null;
        return {
          id: 'key-1',
          orgId: 'org-7',
          name: 'default',
          prefix: 'adr_live',
          hashedKey: hash,
          createdAt: new Date(),
          lastUsedAt: null,
          revokedAt: null,
        };
      },
    },
    decisions: {
      async search(query: DecisionSearchQuery) {
        lastSearchQuery = query;
        return [makeDecisionHit('d1', 0.92), makeDecisionHit('d2', null)];
      },
    },
    orgs: {} as Repositories['orgs'],
    users: {} as Repositories['users'],
    repos: {
      async findByFullName(orgId: string, fullName: string) {
        repoLookups.push({ orgId, fullName });
        return fullName.toLowerCase() === 'acme/api' ? { id: CONNECTED_REPO_ID } : null;
      },
    } as unknown as Repositories['repos'],
  } as unknown as Repositories;
}

let app: FastifyInstance;

beforeEach(async () => {
  app = await buildApp({
    config: testConfig,
    deps: { repositories: makeRepositories(), embedder: fakeEmbedder },
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

describe('POST /v1/decisions/search', () => {
  it('returns hits for a valid API key, org-scoped to the key', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/search',
      headers: { authorization: `Bearer ${RAW_KEY}` },
      payload: { query: 'how do we scope tenants?', paths: ['apps/api/src/x.ts'] },
    });

    expect(res.statusCode).toBe(200);
    const hit = {
      tier: 'MINED',
      status: 'ACTIVE',
      enforcement: 'BLOCKING',
      scope: { includePaths: ['apps/api/**'], excludePaths: [], modules: [] },
    };
    expect(res.json()).toEqual({
      decisions: [
        { id: 'd1', title: 'Decision d1', rationale: 'Because d1', similarity: 0.92, ...hit },
        { id: 'd2', title: 'Decision d2', rationale: 'Because d2', similarity: null, ...hit },
      ],
    });
    // The search was scoped to the key's org and defaulted to ACTIVE.
    expect(lastSearchQuery?.orgId).toBe('org-7');
    expect(lastSearchQuery?.statuses).toEqual(['ACTIVE']);
    expect(lastSearchQuery?.paths).toEqual(['apps/api/src/x.ts']);
    expect(lastSearchQuery?.queryEmbedding).toEqual([0.1, 0.2, 0.3]);
  });

  it('omits repoId for an org-wide search when none is sent (the MCP shape)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/search',
      headers: { authorization: `Bearer ${RAW_KEY}` },
      payload: { query: 'org-wide search' },
    });
    expect(res.statusCode).toBe(200);
    // No repo filter reaches the repository → search spans every repo in the org.
    expect(lastSearchQuery?.orgId).toBe('org-7');
    expect(lastSearchQuery?.repoId).toBeUndefined();
  });

  it('forwards repoId and limit when supplied (the reviewer shape)', async () => {
    const repoId = '00000000-0000-0000-0000-0000000000a1';
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/search',
      headers: { authorization: `Bearer ${RAW_KEY}` },
      payload: { query: 'repo-scoped search', repoId, limit: 5 },
    });
    expect(res.statusCode).toBe(200);
    expect(lastSearchQuery?.repoId).toBe(repoId);
    expect(lastSearchQuery?.limit).toBe(5);
  });

  const search = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/v1/decisions/search',
      headers: { authorization: `Bearer ${RAW_KEY}` },
      payload: { query: 'repo-scoped search', ...payload },
    });

  it('resolves an owner/name repo to its id within the key org (the MCP shape)', async () => {
    const res = await search({ repos: ['acme/api'] });
    expect(res.statusCode).toBe(200);
    expect(repoLookups).toEqual([{ orgId: 'org-7', fullName: 'acme/api' }]);
    expect(lastSearchQuery?.repoId).toBe(CONNECTED_REPO_ID);
  });

  it('takes the first connected candidate: a fork whose upstream is connected', async () => {
    const res = await search({ repos: ['me/api', 'acme/api'] });
    expect(res.statusCode).toBe(200);
    expect(repoLookups.map((l) => l.fullName)).toEqual(['me/api', 'acme/api']);
    expect(lastSearchQuery?.repoId).toBe(CONNECTED_REPO_ID);
  });

  it('stops at the first connected candidate: a team fork whose upstream is not', async () => {
    const res = await search({ repos: ['acme/api', 'oss/api'] });
    expect(res.statusCode).toBe(200);
    expect(repoLookups.map((l) => l.fullName)).toEqual(['acme/api']);
    expect(lastSearchQuery?.repoId).toBe(CONNECTED_REPO_ID);
  });

  it('falls back to an org-wide search when no candidate is connected', async () => {
    const res = await search({ repos: ['someone/fork', 'other/repo'] });
    expect(res.statusCode).toBe(200);
    expect(lastSearchQuery?.repoId).toBeUndefined();
  });

  it('prefers an explicit repoId over repo slugs', async () => {
    const repoId = '00000000-0000-0000-0000-0000000000a1';
    const res = await search({ repoId, repos: ['acme/api'] });
    expect(res.statusCode).toBe(200);
    expect(repoLookups).toEqual([]);
    expect(lastSearchQuery?.repoId).toBe(repoId);
  });

  it('skips a candidate that is not an owner/name slug, without failing', async () => {
    const res = await search({ repos: ['https://github.com/acme/api', 'acme/api'] });
    expect(res.statusCode).toBe(200);
    expect(repoLookups.map((l) => l.fullName)).toEqual(['acme/api']);
    expect(lastSearchQuery?.repoId).toBe(CONNECTED_REPO_ID);
  });

  it('returns 401 when the Authorization header is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/search',
      payload: { query: 'anything' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 401 for an unknown API key', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/search',
      headers: { authorization: 'Bearer wrong-key' },
      payload: { query: 'anything' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects an empty query with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/search',
      headers: { authorization: `Bearer ${RAW_KEY}` },
      payload: { query: '' },
    });
    expect(res.statusCode).toBe(400);
  });
});
