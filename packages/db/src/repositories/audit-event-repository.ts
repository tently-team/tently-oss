import {
  type AuditEvent,
  type AuditEventPage,
  type AuditEventRepository,
  type ListAuditEventsInput,
  type RecordAuditEventInput,
  auditEventSchema,
  recordAuditEventSchema,
} from '@repo/core';
import type { DbClient } from '../client.js';
import type { Prisma, AuditEvent as Row } from '../generated/prisma/client.js';
import { decodeCursor, encodeCursor } from './cursor.js';

const MAX_PAGE = 100;

/**
 * The workspace audit log (core's audit/schema.ts). Append-only: the app role
 * holds INSERT and SELECT only. Newest first, keyset-paged on
 * `(created_at, id)`.
 */
export class PgAuditEventRepository implements AuditEventRepository {
  constructor(private readonly client: DbClient) {}

  async record(orgId: string, input: RecordAuditEventInput): Promise<void> {
    const e = recordAuditEventSchema.parse(input);
    await this.client.withOrgScope(orgId, (tx) =>
      tx.auditEvent.create({
        data: {
          orgId,
          actorGithubUserId:
            e.actor?.githubUserId === null || e.actor === null
              ? null
              : BigInt(e.actor.githubUserId),
          actorLogin: e.actor?.login ?? null,
          action: e.action,
          subjectType: e.subjectType,
          subjectId: e.subjectId,
          subjectLabel: e.subjectLabel,
          data: e.data as Prisma.InputJsonValue,
        },
        select: { id: true },
      }),
    );
  }

  async list(orgId: string, input: ListAuditEventsInput = {}): Promise<AuditEventPage> {
    const limit = Math.min(Math.max(input.limit ?? 50, 1), MAX_PAGE);
    const cursor = input.cursor ? decodeCursor(input.cursor) : null;
    const where: Prisma.AuditEventWhereInput = {
      orgId,
      ...(input.subjectType ? { subjectType: input.subjectType } : {}),
      ...(input.subjectId ? { subjectId: input.subjectId } : {}),
      ...(cursor
        ? {
            OR: [
              { createdAt: { lt: cursor.updatedAt } },
              { createdAt: cursor.updatedAt, id: { lt: cursor.id } },
            ],
          }
        : {}),
    };
    const rows = await this.client.withOrgScope(orgId, (tx) =>
      tx.auditEvent.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      // A row this version can't read (an action a newer deploy added, during
      // the overlap) is skipped, not a 500 for the whole log. The cursor still
      // moves past it.
      events: page.map(mapRow).filter((e): e is AuditEvent => e !== null),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ updatedAt: last.createdAt, id: last.id })
          : null,
    };
  }
}

function mapRow(row: Row): AuditEvent | null {
  const parsed = auditEventSchema.safeParse({
    id: row.id,
    actor:
      row.actorLogin === null
        ? null
        : {
            githubUserId: row.actorGithubUserId === null ? null : Number(row.actorGithubUserId),
            login: row.actorLogin,
          },
    action: row.action,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    subjectLabel: row.subjectLabel,
    data: (row.data ?? {}) as Record<string, unknown>,
    createdAt: row.createdAt,
  });
  return parsed.success ? parsed.data : null;
}
