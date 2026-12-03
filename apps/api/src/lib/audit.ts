import type { AuditAction, AuditSubjectType } from '@repo/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/** Who acted, from an authorized request (`authorize()`'s result). */
export interface AuditCaller {
  orgId: string;
  githubUserId: number;
  githubLogin: string;
}

export interface AuditEntry {
  action: AuditAction;
  subjectType: AuditSubjectType;
  subjectId?: string | null;
  subjectLabel?: string | null;
  data?: Record<string, unknown>;
}

/**
 * Record an action in the workspace audit log (core's audit/schema.ts).
 *
 * Best-effort by design: the action already happened, so a failed audit write
 * is logged and swallowed — never turned into an error for the caller. Awaited
 * (not fire-and-forget) so tests and the next read see it.
 */
export async function recordAudit(
  app: FastifyInstance,
  request: FastifyRequest,
  caller: AuditCaller,
  entry: AuditEntry,
): Promise<void> {
  const audit = app.repositories?.audit;
  if (!audit) return;
  try {
    await audit.record(caller.orgId, {
      actor: { githubUserId: caller.githubUserId, login: caller.githubLogin },
      action: entry.action,
      subjectType: entry.subjectType,
      subjectId: entry.subjectId ?? null,
      subjectLabel: entry.subjectLabel ?? null,
      data: entry.data ?? {},
    });
  } catch (err) {
    request.log.warn({ err, action: entry.action }, 'audit: could not record event');
  }
}
