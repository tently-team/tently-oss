import { randomUUID } from 'node:crypto';
import type { AuditEvent, ListAuditEventsInput, RecordAuditEventInput, Role } from '@repo/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { recordAudit } from '../lib/audit.js';
import type { Repositories } from '../plugins/db.js';

const testConfig = loadConfig({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
});

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';

/** githubUserId → role in every workspace. Anyone else is a non-member. */
const ROLES: Record<number, Role> = { 1: 'owner', 2: 'member', 3: 'viewer' };

function makeFakes(opts: { withAudit?: boolean; failingAudit?: boolean } = {}) {
  const rows: Array<AuditEvent & { orgId: string }> = [];
  const audit = {
    async record(orgId: string, input: RecordAuditEventInput) {
      if (opts.failingAudit) throw new Error('db down');
      rows.unshift({
        orgId,
        id: randomUUID(),
        createdAt: new Date(),
        actor: input.actor,
        action: input.action,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        subjectLabel: input.subjectLabel,
        data: input.data ?? {},
      });
    },
    async list(orgId: string, input: ListAuditEventsInput = {}) {
      const events = rows
        .filter((r) => r.orgId === orgId)
        .filter((r) => !input.subjectType || r.subjectType === input.subjectType)
        .filter((r) => !input.subjectId || r.subjectId === input.subjectId)
        .map(({ orgId: _o, ...e }) => e);
      return { events, nextCursor: null };
    },
  };
  const repositories = {
    ...(opts.withAudit === false ? {} : { audit }),
    memberships: {
      async findForUser(orgId: string, githubUserId: number) {
        const role = ROLES[githubUserId];
        return role
          ? { id: randomUUID(), orgId, githubUserId, githubLogin: 'x', role, createdAt: new Date() }
          : null;
      },
    },
  } as unknown as Repositories;
  return { repositories, audit, rows };
}

let openApp: FastifyInstance | null = null;
afterEach(async () => {
  if (openApp) {
    await openApp.close();
    openApp = null;
  }
});

async function buildTestApp(repositories: Repositories): Promise<FastifyInstance> {
  const app = await buildApp({ config: testConfig, deps: { repositories } });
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
    headers: {
      'x-test-user': JSON.stringify({
        userId: randomUUID(),
        orgId,
        role: 'owner',
        githubUserId,
        githubLogin: `user-${githubUserId}`,
        githubLogins: [`user-${githubUserId}`],
      }),
    },
  });
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie.join('; ') : String(cookie);
}

const event = (subjectId: string): RecordAuditEventInput => ({
  actor: { githubUserId: 1, login: 'user-1' },
  action: 'decision.approved',
  subjectType: 'decision',
  subjectId,
  subjectLabel: 'Use the JobQueue port',
});

describe('GET /v1/audit', () => {
  it('lists the workspace log for owners, scoped to the active workspace', async () => {
    const fakes = makeFakes();
    await fakes.audit.record(ORG_A, event('d1'));
    await fakes.audit.record(ORG_B, event('d2'));
    const app = await buildTestApp(fakes.repositories);
    const res = await app.inject({
      method: 'GET',
      url: '/v1/audit',
      headers: { cookie: await login(app) },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().events.map((e: AuditEvent) => e.subjectId)).toEqual(['d1']);
  });

  it('keeps the whole log from members, but lets them read one decision’s history', async () => {
    const fakes = makeFakes();
    await fakes.audit.record(ORG_A, event('d1'));
    const app = await buildTestApp(fakes.repositories);
    const cookie = await login(app, 3);
    const all = await app.inject({ method: 'GET', url: '/v1/audit', headers: { cookie } });
    expect(all.statusCode).toBe(403);
    const typeOnly = await app.inject({
      method: 'GET',
      url: '/v1/audit?subjectType=decision',
      headers: { cookie },
    });
    expect(typeOnly.statusCode).toBe(403);
    const one = await app.inject({
      method: 'GET',
      url: '/v1/audit?subjectType=decision&subjectId=d1',
      headers: { cookie },
    });
    expect(one.statusCode).toBe(200);
    expect(one.json().events).toHaveLength(1);
  });

  it('refuses non-members and reports 503 without the store', async () => {
    const app = await buildTestApp(makeFakes({ withAudit: false }).repositories);
    const outsider = await app.inject({
      method: 'GET',
      url: '/v1/audit',
      headers: { cookie: await login(app, 99) },
    });
    expect(outsider.statusCode).toBe(403);
    const owner = await app.inject({
      method: 'GET',
      url: '/v1/audit',
      headers: { cookie: await login(app) },
    });
    expect(owner.statusCode).toBe(503);
  });
});

describe('recordAudit', () => {
  it('never fails the caller when the write fails', async () => {
    const fakes = makeFakes({ failingAudit: true });
    const app = await buildTestApp(fakes.repositories);
    const warnings: unknown[] = [];
    const request = { log: { warn: (o: unknown) => warnings.push(o) } } as never;
    await expect(
      recordAudit(
        app,
        request,
        { orgId: ORG_A, githubUserId: 1, githubLogin: 'user-1' },
        {
          action: 'workspace.renamed',
          subjectType: 'workspace',
        },
      ),
    ).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
  });
});
