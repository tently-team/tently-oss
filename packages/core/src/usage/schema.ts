/**
 * Review usage — what a workspace's PR reviews consumed (reviews, time to
 * review, model spend), so a self-hosted install can watch its LLM bill.
 *
 * One table backs this (implemented in `@repo/db`): `review_runs`, one
 * append-only row per review attempt, written when the attempt ends. The source
 * of every usage number. Keyed on the review's trace id, so re-recording an
 * attempt is a no-op.
 *
 * Pure: the zod schemas (API responses + query validation) and the repository port.
 */
import { z } from 'zod';

/** How one review attempt ended. Only `completed` attempts posted a review. */
export const reviewRunStatusSchema = z.enum([
  'completed',
  'failed',
  /** The worker shut down mid-review; pg-boss retries it as a new attempt. */
  'interrupted',
]);
export type ReviewRunStatus = z.infer<typeof reviewRunStatusSchema>;

/** Whose key paid for a run's model calls: ours, the workspace's own (BYOK), or both. */
export const reviewRunKeySourceSchema = z.enum(['platform', 'org', 'mixed']);
export type ReviewRunKeySource = z.infer<typeof reviewRunKeySourceSchema>;

/** The model spend of one review attempt, summed from its LLM calls. */
export interface ReviewRunUsage {
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Estimated at list price from `@repo/core`'s price table. */
  costUsd: number;
  /**
   * The part of `costUsd` billed to the workspace's own key (BYOK) — not ours to
   * pay. Omitted → read from `keySource` (all of it when `org`, none otherwise).
   */
  orgCostUsd?: number;
  /** Null when the attempt made no model calls. */
  keySource: ReviewRunKeySource | null;
}

/** One finished review attempt, as the worker records it. */
export interface RecordReviewRunInput {
  /** The review's trace id (also its Langfuse trace id) — the idempotency key. */
  id: string;
  orgId: string;
  repoId: string;
  githubRepoId: number;
  /** Snapshot, so usage still reads after the repo is disconnected. */
  repoFullName: string;
  prNumber: number;
  headSha: string;
  prTitle?: string | null;
  prAuthor?: string | null;
  status: ReviewRunStatus;
  /** When the review was asked for (webhook / mention); null when unknown. */
  requestedAt?: Date | null;
  startedAt: Date;
  finishedAt: Date;
  findingsCount?: number | null;
  /** Model spend; null when none was captured. */
  usage?: ReviewRunUsage | null;
  /** Review sandbox (E2B) time and its estimated cost; null for local runs. */
  sandbox?: { seconds: number; costUsd: number } | null;
  /**
   * Why a `failed` / `interrupted` attempt ended: error class, message and the top
   * of the stack, secrets redacted by the caller. Kept for operators reading the
   * table — never shown to the workspace.
   */
  error?: string | null;
}

/** The window sizes the usage page offers. */
export const usageWindowDaysSchema = z.coerce
  .number()
  .int()
  .refine((d) => d === 7 || d === 30 || d === 90, 'days must be 7, 30 or 90')
  .default(30);

/** `GET /v1/usage` query. `repoId` narrows every number to one repository. */
export const usageSummaryQuerySchema = z.object({
  days: usageWindowDaysSchema,
  repoId: z.string().uuid().optional(),
});
export type UsageSummaryQuery = z.infer<typeof usageSummaryQuerySchema>;

/** `GET /v1/usage/prs` query. */
export const usagePrListQuerySchema = z.object({
  days: usageWindowDaysSchema,
  repoId: z.string().uuid().optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type UsagePrListQuery = z.infer<typeof usagePrListQuerySchema>;

/**
 * Headline numbers for one window. Every cost is what completed reviews cost,
 * all-in (model calls + review sandbox — recorded per part on `review_runs`,
 * exposed only as the total); failed attempts are never counted. Null when cost
 * is hidden.
 */
export const usageTotalsSchema = z.object({
  /** Distinct PRs with at least one posted review in the window. */
  prsReviewed: z.number().int().nonnegative(),
  /** Posted reviews (completed runs). */
  reviews: z.number().int().nonnegative(),
  failedReviews: z.number().int().nonnegative(),
  /** Distinct issues posted (deduped across a PR's re-reviews by fingerprint). */
  issues: z.number().int().nonnegative(),
  /** The subset of `issues` at HIGH or CRITICAL severity. */
  highSeverityIssues: z.number().int().nonnegative(),
  /** Request (webhook/mention) → review posted. */
  medianTimeToReviewMs: z.number().nonnegative().nullable(),
  p90TimeToReviewMs: z.number().nonnegative().nullable(),
  /** Per PR = the sum of that PR's runs in the window. */
  medianCostPerPrUsd: z.number().nonnegative().nullable(),
  p90CostPerPrUsd: z.number().nonnegative().nullable(),
  totalCostUsd: z.number().nonnegative().nullable(),
});
export type UsageTotals = z.infer<typeof usageTotalsSchema>;

/** One UTC day of the usage series. Days with no activity are zero-filled. */
export const usageDaySchema = z.object({
  /** `YYYY-MM-DD` (UTC). */
  date: z.string(),
  reviews: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  issues: z.number().int().nonnegative(),
  highSeverityIssues: z.number().int().nonnegative(),
  /** All-in cost of the day's completed reviews. Null when cost is hidden. */
  costUsd: z.number().nonnegative().nullable(),
});
export type UsageDay = z.infer<typeof usageDaySchema>;

export const usageRepoRowSchema = z.object({
  repoId: z.string().uuid(),
  repoFullName: z.string(),
  prsReviewed: z.number().int().nonnegative(),
  reviews: z.number().int().nonnegative(),
  issues: z.number().int().nonnegative(),
  medianTimeToReviewMs: z.number().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
});
export type UsageRepoRow = z.infer<typeof usageRepoRowSchema>;

/** `GET /v1/usage` response. */
export const usageSummarySchema = z.object({
  windowDays: z.number().int(),
  /** The repository the numbers are narrowed to; null = the whole workspace. */
  repoId: z.string().uuid().nullable(),
  /** Inclusive window bounds (UTC day starts / now). */
  from: z.coerce.date(),
  to: z.coerce.date(),
  /**
   * Whether dollar figures are shown (`USAGE_COST_VISIBILITY`). When false every
   * cost field is null — cost is still recorded, just not exposed.
   */
  costVisible: z.boolean(),
  current: usageTotalsSchema,
  /** The window immediately before `current`, for period-over-period deltas. */
  previous: usageTotalsSchema,
  daily: z.array(usageDaySchema),
  byRepo: z.array(usageRepoRowSchema),
});
export type UsageSummary = z.infer<typeof usageSummarySchema>;

/** One PR in the usage table. */
export const usagePrRowSchema = z.object({
  repoId: z.string().uuid(),
  repoFullName: z.string(),
  prNumber: z.number().int().positive(),
  prTitle: z.string().nullable(),
  prAuthor: z.string().nullable(),
  reviews: z.number().int().nonnegative(),
  failedReviews: z.number().int().nonnegative(),
  issues: z.number().int().nonnegative(),
  lastReviewedAt: z.coerce.date(),
  costUsd: z.number().nonnegative().nullable(),
});
export type UsagePrRow = z.infer<typeof usagePrRowSchema>;

/** `GET /v1/usage/prs` response. */
export const usagePrListSchema = z.object({
  items: z.array(usagePrRowSchema),
  nextCursor: z.string().optional(),
});
export type UsagePrList = z.infer<typeof usagePrListSchema>;

/** What the repository aggregates over: a time window, optionally one repo. */
export interface UsageWindow {
  /** Inclusive start (a UTC day start). */
  from: Date;
  /** Exclusive end. */
  to: Date;
  /** Narrow to one repository; omitted = the whole workspace. */
  repoId?: string;
}

export interface UsageQueryOptions {
  /** Return dollar figures; when false every cost field is null. */
  includeCost: boolean;
}

/**
 * Data access for review usage. Every method is org-scoped (`withOrgScope` in the
 * Postgres implementation), and the tables' FORCE RLS policies are the backstop.
 */
export interface UsageRepository {
  /** Append one finished review attempt. Idempotent on `input.id`. */
  recordRun(input: RecordReviewRunInput): Promise<void>;
  /** Totals for one window. */
  totals(orgId: string, window: UsageWindow, opts: UsageQueryOptions): Promise<UsageTotals>;
  /** Zero-filled per-day series for one window. */
  daily(orgId: string, window: UsageWindow, opts: UsageQueryOptions): Promise<UsageDay[]>;
  /** Per-repo breakdown for one window, busiest first. */
  byRepo(orgId: string, window: UsageWindow, opts: UsageQueryOptions): Promise<UsageRepoRow[]>;
  /** PRs reviewed in the window, most recently reviewed first; keyset-paginated. */
  listPrs(
    orgId: string,
    window: UsageWindow,
    page: { cursor?: string; limit: number },
    opts: UsageQueryOptions,
  ): Promise<UsagePrList>;
}
