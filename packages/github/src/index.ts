/**
 * @repo/github — GitHub App integration.
 *
 * Three concerns, all consumed by the API app (which wires them to HTTP):
 * - app: App auth → short-lived installation tokens + Octokit.
 * - webhooks: verify signatures, parse events, map to jobs.
 * - reporting: Check Runs + finding→comment rendering/posting.
 *
 * No GitHub API specifics leak into `core`/`reviewer`: those depend on
 * interfaces, and this package is the concrete adapter.
 */

export {
  createGitHubApp,
  type GitHubApp,
  type GitHubConfig,
  type InstallationOctokit,
  type InstallationToken,
  loadGitHubConfig,
} from './app.js';
export {
  type GitHubRequestPolicy,
  MAX_INLINE_RETRIES,
  MAX_INLINE_WAIT_S,
  MAX_READ_RETRIES,
  githubRateLimitResetAt,
  octokitFor,
  patientRequestPlugin,
  retryShortRateLimit,
} from './rate-limit.js';
export {
  type AccountInstallations,
  type AppInstallationRepo,
  type MatchedInstallation,
  type RepoCommit,
  findInstallationIdForAccount,
  findInstallationsForAccounts,
  findRepoInstallationId,
  getInstallationRepository,
  getRepoCommit,
  listInstallationRepositories,
  listRepoBranches,
} from './installations.js';
export {
  type FindingCommand,
  type JobEnvelope,
  type ParsedFindingCommandEvent,
  type ParsedInstallationEvent,
  type Mention,
  type ParsedMentionEvent,
  type ParsedPullRequestAction,
  type ParsedPullRequestEvent,
  type ParsedWebhookEvent,
  parseFindingCommand,
  parseMention,
  parseWebhookEvent,
  type RepoScope,
  type RepoScopeResolver,
  signWebhookPayload,
  skipsDependencyPr,
  verifyWebhookSignature,
  type WebhookRepoRef,
  webhookEventToJob,
  webhookEventToJobs,
} from './webhooks.js';
export {
  type AddIssueCommentReactionArgs,
  addIssueCommentReaction,
  type AddPrReactionArgs,
  addPrReaction,
  type AddReviewCommentReactionArgs,
  addReviewCommentReaction,
  canTriggerReview,
  type CheckRun,
  type CheckRunConclusion,
  type CheckRunOutput,
  type CheckRunStatus,
  type CollaboratorPermission,
  completeCheckRun,
  createCheckRun,
  type CreateCheckRunArgs,
  getCollaboratorPermission,
  type GetCollaboratorPermissionArgs,
  getPullRequest,
  type GetPullRequestArgs,
  type OctokitLike,
  parseRepoTarget,
  type PullRequestRef,
  type PostedComment,
  type PostFindingCommentArgs,
  postFindingComment,
  type PostIssueCommentArgs,
  postIssueComment,
  type ReactionContent,
  renderFindingComment,
  renderReviewComment,
  REVIEW_COMMENT_MARKER,
  type ReviewCommentItem,
  type RepoTarget,
  startCheckRun,
  type UpdateCheckRunArgs,
  updateCheckRun,
  type UpsertReviewCommentArgs,
  upsertReviewComment,
} from './reporting.js';
