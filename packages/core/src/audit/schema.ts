import { z } from 'zod';

/**
 * The workspace audit log: who did what, when. Append-only (the app role can
 * insert and read, never change or delete a row). It backs a decision's
 * history and the owners' Activity log in Settings.
 *
 * Recording is best-effort at the call site — an audit write that fails is
 * logged, never surfaced: the action itself already happened.
 */

/** What the event is about. */
export const auditSubjectTypeSchema = z.enum([
  'decision',
  'member',
  'invite',
  'api_key',
  'repo',
  'workspace',
]);
export type AuditSubjectType = z.infer<typeof auditSubjectTypeSchema>;

/**
 * Every action the log records, as `<subject>.<verb>`. Add new ones here (and
 * to the web's labels) — the DB only checks the shape.
 */
export const auditActionSchema = z.enum([
  'decision.created',
  'decision.imported',
  'decision.edited',
  'decision.approved',
  'decision.rejected',
  'decision.archived',
  'decision.restored',
  'decision.deleted',
  'member.role_changed',
  'member.removed',
  'member.left',
  'member.joined',
  'invite.created',
  'invite.revoked',
  'invite.declined',
  'api_key.created',
  'api_key.revoked',
  'repo.added',
  'repo.indexed',
  'repo.enabled',
  'repo.disabled',
  'repo.deleted',
  'repo.settings_changed',
  'workspace.renamed',
  'workspace.defaults_changed',
  'workspace.llm_key_changed',
]);
export type AuditAction = z.infer<typeof auditActionSchema>;

/** Who acted: a signed-in member, or null for Tently itself (webhooks, jobs). */
export const auditActorSchema = z.object({
  githubUserId: z.number().int().nullable(),
  login: z.string().min(1),
});
export type AuditActor = z.infer<typeof auditActorSchema>;

/** Small, display-only details (old → new values, counts). Never secrets. */
export const auditDataSchema = z.record(z.string(), z.unknown());

export const recordAuditEventSchema = z.object({
  actor: auditActorSchema.nullable(),
  action: auditActionSchema,
  subjectType: auditSubjectTypeSchema,
  /** The subject's id (decision id, repo id, member login…); null for the workspace. */
  subjectId: z.string().min(1).max(200).nullable(),
  /** A label kept with the event, so it still reads after the subject is gone. */
  subjectLabel: z.string().max(300).nullable(),
  data: auditDataSchema.default({}),
});
export type RecordAuditEventInput = z.input<typeof recordAuditEventSchema>;

export const auditEventSchema = recordAuditEventSchema.extend({
  id: z.string().uuid(),
  createdAt: z.coerce.date(),
});
export type AuditEvent = z.infer<typeof auditEventSchema>;

export interface ListAuditEventsInput {
  subjectType?: AuditSubjectType;
  subjectId?: string;
  /** Newest first; at most this many (capped at 100). */
  limit?: number;
  /** Opaque cursor from a previous page's `nextCursor`. */
  cursor?: string | null;
}

export interface AuditEventPage {
  events: AuditEvent[];
  nextCursor: string | null;
}

/** Implemented in `@repo/db`. Org-scoped like every tenant table. */
export interface AuditEventRepository {
  record(orgId: string, input: RecordAuditEventInput): Promise<void>;
  list(orgId: string, input?: ListAuditEventsInput): Promise<AuditEventPage>;
}
