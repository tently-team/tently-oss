/**
 * The workspace audit log: newest first, keyset-paged, filterable by subject.
 * Requires a real Postgres with migrations applied (see the db README).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DbClient, createClient } from '../src/client.js';
import { PgAuditEventRepository } from '../src/repositories/audit-event-repository.js';
import { PgOrgRepository } from '../src/repositories/org-repository.js';

let client: DbClient;
let audit: PgAuditEventRepository;
let orgId: string;
const marker = `audit-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

beforeAll(async () => {
  client = createClient();
  audit = new PgAuditEventRepository(client);
  const org = await new PgOrgRepository(client).create({ name: `${marker}-org` });
  orgId = org.id;
});

afterAll(async () => {
  if (client && orgId) await new PgOrgRepository(client).remove(orgId);
  await client?.close();
});

describe('PgAuditEventRepository', () => {
  it('lists newest first, pages with a cursor, and filters by subject', async () => {
    const actor = { githubUserId: 42, login: 'octo' };
    for (let i = 0; i < 5; i++) {
      await audit.record(orgId, {
        actor,
        action: i % 2 === 0 ? 'decision.approved' : 'member.role_changed',
        subjectType: i % 2 === 0 ? 'decision' : 'member',
        subjectId: i % 2 === 0 ? 'd1' : 'alice',
        subjectLabel: `event ${i}`,
        data: { i },
      });
    }
    await audit.record(orgId, {
      actor: null,
      action: 'repo.indexed',
      subjectType: 'repo',
      subjectId: 'r1',
      subjectLabel: 'acme/api',
    });

    const first = await audit.list(orgId, { limit: 4 });
    expect(first.events).toHaveLength(4);
    expect(first.events[0]?.action).toBe('repo.indexed');
    expect(first.events[0]?.actor).toBeNull();
    expect(first.nextCursor).not.toBeNull();
    const second = await audit.list(orgId, { limit: 4, cursor: first.nextCursor });
    expect(second.events).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    const ids = new Set([...first.events, ...second.events].map((e) => e.id));
    expect(ids.size).toBe(6);

    const decision = await audit.list(orgId, { subjectType: 'decision', subjectId: 'd1' });
    expect(decision.events.map((e) => e.data.i)).toEqual([4, 2, 0]);
    expect(decision.events[0]?.actor).toEqual(actor);
  });

  it('skips a row it can’t read (an action from a newer deploy) instead of failing the page', async () => {
    // Written the way a newer version would: an action this one doesn't know.
    await client.withOrgScope(orgId, (tx) =>
      tx.auditEvent.create({
        data: { orgId, action: 'decision.teleported', subjectType: 'decision', subjectId: 'dX' },
      }),
    );
    const page = await audit.list(orgId, { subjectType: 'decision', subjectId: 'dX' });
    expect(page.events).toEqual([]);
  });

  it('rejects an unknown action before it reaches the database', async () => {
    await expect(
      audit.record(orgId, {
        actor: null,
        // @ts-expect-error — not a known action
        action: 'decision.exploded',
        subjectType: 'decision',
        subjectId: null,
        subjectLabel: null,
      }),
    ).rejects.toThrow();
  });
});
