import { describe, expect, it } from 'vitest';
import type { DbClient } from '../client.js';
import type { RepoIndexState as RepoIndexStateRow } from '../generated/prisma/client.js';
import {
  INDEX_STATUS_CHANNEL,
  PgIndexStateRepository,
  indexStatusNotifyPayload,
  mapIndexStateRow,
} from './index-state-repository.js';

function makeRow(overrides: Partial<RepoIndexStateRow> = {}): RepoIndexStateRow {
  return {
    orgId: '22222222-2222-2222-2222-222222222222',
    repoId: '33333333-3333-3333-3333-333333333333',
    status: 'READY',
    lastIndexedSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    prMiningCursor: 128,
    error: null,
    progress: null,
    updatedAt: new Date('2026-01-02T00:00:00Z'),
    ...overrides,
  };
}

/** A raw query captured from the fake tx: the rendered SQL and its bound params. */
interface CapturedQuery {
  sql: string;
  params: unknown[];
}

/**
 * A fake DbClient whose `withOrgScope` hands the callback a tx satisfying the
 * Prisma calls the repository makes, and records every `$queryRaw` template. Lets
 * us assert the `pg_notify` fires — with its values bound, not interpolated —
 * without a real Postgres.
 */
function makeFakeClient(row: RepoIndexStateRow) {
  const executed: CapturedQuery[] = [];
  const queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    // Render the template the way the driver would: `$1`, `$2`, … placeholders.
    const sql = strings.reduce(
      (acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ''),
      '',
    );
    executed.push({ sql, params: values });
    return [];
  };
  const tx = {
    repoIndexState: {
      findFirst: async () => row,
      createMany: async () => ({ count: 1 }),
      updateMany: async () => ({ count: 1 }),
    },
    $queryRaw: queryRaw,
  };
  const client = {
    withOrgScope: async <T>(_orgId: string, fn: (tx: unknown) => Promise<T>) => fn(tx),
  } as unknown as DbClient;
  return { client, executed };
}

describe('mapIndexStateRow', () => {
  it('maps a row onto RepoIndexState', () => {
    const state = mapIndexStateRow(makeRow());
    expect(state.orgId).toBe('22222222-2222-2222-2222-222222222222');
    expect(state.repoId).toBe('33333333-3333-3333-3333-333333333333');
    expect(state.status).toBe('READY');
    expect(state.lastIndexedSha).toBe('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
    expect(state.prMiningCursor).toBe(128);
    expect(state.error).toBeNull();
    expect(state.updatedAt).toBeInstanceOf(Date);
  });

  it('carries nullable fields through untouched (PENDING, nothing indexed yet)', () => {
    const state = mapIndexStateRow(
      makeRow({ status: 'PENDING', lastIndexedSha: null, prMiningCursor: null }),
    );
    expect(state.status).toBe('PENDING');
    expect(state.lastIndexedSha).toBeNull();
    expect(state.prMiningCursor).toBeNull();
  });

  it('carries a FAILED status with its error detail', () => {
    const state = mapIndexStateRow(makeRow({ status: 'FAILED', error: 'clone timed out' }));
    expect(state.status).toBe('FAILED');
    expect(state.error).toBe('clone timed out');
  });
});

describe('indexStatusNotifyPayload', () => {
  it('emits only the fields the SSE contract carries', () => {
    const payload = indexStatusNotifyPayload(mapIndexStateRow(makeRow()));
    expect(JSON.parse(payload)).toEqual({
      orgId: '22222222-2222-2222-2222-222222222222',
      repoId: '33333333-3333-3333-3333-333333333333',
      status: 'READY',
      error: null,
      lastIndexedSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      progress: null,
    });
  });

  it('carries the live phase snapshot when indexing', () => {
    const progress = { phase: 'mining_prs' as const, current: 12, total: 50 };
    const payload = indexStatusNotifyPayload(
      mapIndexStateRow(makeRow({ status: 'INDEXING', progress })),
    );
    expect(JSON.parse(payload).progress).toEqual(progress);
  });
});

describe('PgIndexStateRepository notify-on-write', () => {
  it('fires a pg_notify carrying the new state after update()', async () => {
    const row = makeRow({ status: 'INDEXING', error: null });
    const { client, executed } = makeFakeClient(row);
    const repo = new PgIndexStateRepository(client);

    const state = await repo.update(row.orgId, row.repoId, { status: 'INDEXING' });

    expect(state.status).toBe('INDEXING');
    // The only raw query in update() is the notify.
    expect(executed).toHaveLength(1);
    expect(executed[0]!.sql).toContain('pg_notify');
    // Channel + payload are bound params (never string-interpolated).
    expect(executed[0]!.params).toEqual([INDEX_STATUS_CHANNEL, indexStatusNotifyPayload(state)]);
  });

  it('setProgress persists the phase and notifies with it in the payload', async () => {
    const progress = { phase: 'mining_prs' as const, current: 3, total: 42 };
    const row = makeRow({ status: 'INDEXING', progress });
    const { client, executed } = makeFakeClient(row);
    const repo = new PgIndexStateRepository(client);

    await repo.setProgress(row.orgId, row.repoId, progress);

    // Delegates to update() → one notify carrying the progress snapshot.
    expect(executed).toHaveLength(1);
    expect(executed[0]!.sql).toContain('pg_notify');
    expect(JSON.parse(executed[0]!.params[1] as string).progress).toEqual(progress);
  });

  it('fires a pg_notify after ensure()', async () => {
    const row = makeRow({ status: 'PENDING', lastIndexedSha: null, prMiningCursor: null });
    const { client, executed } = makeFakeClient(row);
    const repo = new PgIndexStateRepository(client);

    const state = await repo.ensure(row.orgId, row.repoId);

    expect(state.status).toBe('PENDING');
    expect(executed).toHaveLength(1);
    expect(executed[0]!.sql).toContain('pg_notify');
    expect(executed[0]!.params).toEqual([INDEX_STATUS_CHANNEL, indexStatusNotifyPayload(state)]);
  });
});
