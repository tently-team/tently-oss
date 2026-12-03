import type { IndexProgress, IndexStateRepository, IndexStatus, RepoIndexState } from '@repo/core';
import type { DbClient, OrgScopedTx } from '../client.js';
import { Prisma } from '../generated/prisma/client.js';
import type { RepoIndexState as RepoIndexStateRow } from '../generated/prisma/client.js';

/**
 * Postgres LISTEN/NOTIFY channel the API's SSE endpoint (`GET /v1/repos/events`)
 * subscribes to. Every index-state write fires a notification on this channel so
 * the dashboard can push status changes to the browser in real time instead of
 * polling. The payload carries `orgId` so the (non-tenant-scoped) listener can
 * filter to the caller's org in application code.
 */
export const INDEX_STATUS_CHANNEL = 'index_status';

/**
 * Repo index-state repository. One row per (org, repo) — the composite primary
 * key makes `ensure` a race-safe upsert (insert-or-ignore, then read). Every
 * method runs inside `withOrgScope`, so RLS applies. Maps onto core's
 * `RepoIndexState`.
 *
 * Every write (`ensure`, `update`) emits a `pg_notify` on `INDEX_STATUS_CHANNEL`
 * in the SAME transaction as the row change, so the notification is delivered
 * only if the write commits (Postgres holds NOTIFY until commit).
 */
export class PgIndexStateRepository implements IndexStateRepository {
  constructor(private readonly client: DbClient) {}

  async get(orgId: string, repoId: string): Promise<RepoIndexState | null> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.repoIndexState.findFirst({ where: { orgId, repoId } });
      return row ? mapIndexStateRow(row) : null;
    });
  }

  async listByOrg(orgId: string): Promise<RepoIndexState[]> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const rows = await tx.repoIndexState.findMany({ where: { orgId } });
      return rows.map(mapIndexStateRow);
    });
  }

  async ensure(orgId: string, repoId: string): Promise<RepoIndexState> {
    return this.client.withOrgScope(orgId, async (tx) => {
      // Insert the PENDING row, or leave the existing one untouched, then read it
      // back — idempotent on install and safe under a concurrent first webhook.
      await tx.repoIndexState.createMany({
        data: [{ orgId, repoId, status: 'PENDING' }],
        skipDuplicates: true,
      });
      const row = await tx.repoIndexState.findFirst({ where: { orgId, repoId } });
      const state = mapIndexStateRow(row!);
      await notifyIndexStatus(tx, state);
      return state;
    });
  }

  async update(
    orgId: string,
    repoId: string,
    patch: Partial<
      Pick<RepoIndexState, 'status' | 'lastIndexedSha' | 'prMiningCursor' | 'error' | 'progress'>
    >,
  ): Promise<RepoIndexState> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const data: Prisma.RepoIndexStateUpdateManyMutationInput = { updatedAt: new Date() };
      if (patch.status !== undefined) data.status = patch.status;
      if (patch.lastIndexedSha !== undefined) data.lastIndexedSha = patch.lastIndexedSha;
      if (patch.prMiningCursor !== undefined) data.prMiningCursor = patch.prMiningCursor;
      if (patch.error !== undefined) data.error = patch.error;
      // `progress` is jsonb: an explicit null must reach the DB as SQL NULL, which
      // Prisma spells `Prisma.DbNull` (plain `null` is rejected for Json fields,
      // and `Prisma.JsonNull` would store the JSON literal `null` instead).
      if (patch.progress !== undefined) {
        data.progress =
          patch.progress === null ? Prisma.DbNull : (patch.progress as Prisma.InputJsonValue);
      }

      const { count } = await tx.repoIndexState.updateMany({ where: { orgId, repoId }, data });
      if (count === 0) throw new Error(`Repo index state for ${repoId} not found`);
      const row = await tx.repoIndexState.findFirst({ where: { orgId, repoId } });
      const state = mapIndexStateRow(row!);
      await notifyIndexStatus(tx, state);
      return state;
    });
  }

  async setProgress(orgId: string, repoId: string, progress: IndexProgress | null): Promise<void> {
    await this.update(orgId, repoId, { progress });
  }

  async reset(orgId: string, repoId: string): Promise<void> {
    await this.client.withOrgScope(orgId, async (tx) => {
      await tx.repoIndexState.deleteMany({ where: { orgId, repoId } });
    });
  }

  async countIndexing(orgId: string, exceptRepoId: string, freshWithinMs: number): Promise<number> {
    return this.client.withOrgScope(orgId, (tx) =>
      tx.repoIndexState.count({
        where: {
          orgId,
          status: 'INDEXING',
          repoId: { not: exceptRepoId },
          updatedAt: { gt: new Date(Date.now() - freshWithinMs) },
        },
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-testable without Postgres)
// ---------------------------------------------------------------------------

/**
 * Build the JSON string broadcast on `INDEX_STATUS_CHANNEL`. Only the fields the
 * dashboard needs to update a repo's status card — kept in sync with the SSE
 * `data` contract in `apps/api` (`GET /v1/repos/events`).
 */
export function indexStatusNotifyPayload(state: RepoIndexState): string {
  return JSON.stringify({
    orgId: state.orgId,
    repoId: state.repoId,
    status: state.status,
    error: state.error,
    lastIndexedSha: state.lastIndexedSha,
    progress: state.progress,
  });
}

/**
 * Fire `pg_notify(INDEX_STATUS_CHANNEL, payload)` on the given transaction. The
 * payload is passed as a bound parameter (never string-interpolated). Runs inside
 * the same transaction as the row write, so the notification only fires on commit.
 */
export async function notifyIndexStatus(tx: OrgScopedTx, state: RepoIndexState): Promise<void> {
  const payload = indexStatusNotifyPayload(state);
  // `pg_notify` returns `void`, which Prisma's raw-result deserializer rejects —
  // cast it to text so the (ignored) result is a type it can decode.
  await tx.$queryRaw`select pg_notify(${INDEX_STATUS_CHANNEL}, ${payload})::text`;
}

/** Map a DB row onto core's `RepoIndexState`. */
export function mapIndexStateRow(row: RepoIndexStateRow): RepoIndexState {
  return {
    orgId: row.orgId,
    repoId: row.repoId,
    status: row.status as IndexStatus,
    lastIndexedSha: row.lastIndexedSha,
    prMiningCursor: row.prMiningCursor,
    error: row.error,
    progress: (row.progress as IndexProgress | null) ?? null,
    updatedAt: row.updatedAt,
  };
}
