/**
 * @repo/db
 *
 * The Prisma schema (prisma/schema.prisma), the org-scoped Postgres client, and
 * repository implementations of the interfaces declared in `@repo/core`.
 */
export const PACKAGE_NAME = '@repo/db';

export { EMBEDDING_DIM } from './embedding.js';
export {
  createClient,
  ORG_SCOPE_GUC,
  type DbClient,
  type Database,
  type OrgScopedTx,
} from './client.js';
// The generated Prisma model types, for consumers that need a row shape.
export type * as Models from './generated/prisma/models.js';
export { PgOrgRepository } from './repositories/org-repository.js';
export { PgUserRepository } from './repositories/user-repository.js';
export { PgMembershipRepository } from './repositories/membership-repository.js';
export { PgInviteRepository } from './repositories/invite-repository.js';
export { PgRepoRepository } from './repositories/repo-repository.js';
export { PgApiKeyRepository } from './repositories/api-key-repository.js';
export {
  PgOrgLlmKeyRepository,
  mapOrgLlmKey,
} from './repositories/org-llm-key-repository.js';
export { AesGcmSecretCipher, createSecretCipher } from './secret-cipher.js';
export {
  PgDecisionRepository,
  mapDecisionRow,
  mapRawDecisionRow,
  scopeMatchesPaths,
  globMatch,
  applyFeedbackToSignals,
  clampLimit,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
} from './repositories/decision-repository.js';
export {
  encodeCursor,
  decodeCursor,
  encodePrCursor,
  decodePrCursor,
  type ListCursor,
  type PrListCursor,
} from './repositories/cursor.js';
export {
  PgFindingRepository,
  mapFindingRow,
  mapRawFindingRow,
  summarizePr,
  stateForFeedbackSignal,
  feedbackSignalToDecisionFeedback,
} from './repositories/finding-repository.js';
export {
  PgIndexStateRepository,
  mapIndexStateRow,
  indexStatusNotifyPayload,
  notifyIndexStatus,
  INDEX_STATUS_CHANNEL,
} from './repositories/index-state-repository.js';
export { PgWebhookDeliveryStore } from './repositories/webhook-delivery-store.js';
export {
  PgUsageRepository,
  MAX_USAGE_PR_PAGE,
  fillDays,
} from './repositories/usage-repository.js';
export { PgBossJobQueue } from './jobs/pg-boss-queue.js';
export { PgOrgRepoDefaultsRepository } from './repositories/org-repo-defaults-repository.js';
export { PgAuditEventRepository } from './repositories/audit-event-repository.js';
