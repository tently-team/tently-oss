/**
 * Review settings changed on many repos at once ("apply to all"), and a
 * workspace's defaults for new repositories. Pure schemas.
 *
 * Branch targeting can be set on many repos too: `default_only` still resolves
 * against each repo's own default branch, and `custom` globs (`release/*`) apply
 * as written to every repo.
 */
import { z } from 'zod';
import { DEFAULT_PR_MINING_LIMIT, MAX_PR_MINING_LIMIT } from '../jobs/payloads.js';
import { reviewBranchModeSchema } from './branch-targeting.js';
import { reviewCheckModeSchema } from './review-check.js';
import { type ReviewTriggerMode, reviewTriggerModeSchema } from './review-trigger.js';

/** The settings a bulk change can set; at least one. */
export const repoBulkSettingsSchema = z
  .object({
    reviewTriggerMode: reviewTriggerModeSchema.optional(),
    reviewCheckMode: reviewCheckModeSchema.optional(),
    reviewDependencyPrs: z.boolean().optional(),
    /** Branch targeting: the mode and its patterns travel together. */
    reviewBranchMode: reviewBranchModeSchema.optional(),
    reviewBranchPatterns: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    prMiningLimit: z.number().int().min(1).max(MAX_PR_MINING_LIMIT).optional(),
  })
  .strict()
  .refine((s) => Object.values(s).some((v) => v !== undefined), {
    message: 'Set at least one setting.',
  })
  .refine((s) => s.reviewBranchPatterns === undefined || s.reviewBranchMode !== undefined, {
    message: 'Branch patterns need a branch mode.',
    path: ['reviewBranchMode'],
  })
  .refine((s) => s.reviewBranchMode !== 'custom' || (s.reviewBranchPatterns?.length ?? 0) > 0, {
    message: 'Custom branch targeting needs at least one branch pattern.',
    path: ['reviewBranchPatterns'],
  });
export type RepoBulkSettings = z.infer<typeof repoBulkSettingsSchema>;

/** Which repos a bulk change targets: every repo in the workspace, or these ids. */
export const repoSelectionSchema = z.union([
  z.literal('all'),
  z.array(z.string().uuid()).min(1).max(1000),
]);
export type RepoSelection = z.infer<typeof repoSelectionSchema>;

/**
 * A workspace's defaults for new repositories: every per-repo review setting,
 * the PR history a first index mines, and whether a repo granted on GitHub later
 * (outside the dashboard) starts on. Copied onto a repo when it is registered,
 * never read back from the workspace at review time — "apply to all" sets them on
 * existing repos explicitly.
 */
export const repoDefaultsSchema = z
  .object({
    newRepoEnabled: z.boolean(),
    reviewTriggerMode: reviewTriggerModeSchema,
    reviewCheckMode: reviewCheckModeSchema,
    reviewBranchMode: reviewBranchModeSchema,
    reviewBranchPatterns: z.array(z.string().trim().min(1).max(200)).max(50),
    reviewDependencyPrs: z.boolean(),
    prMiningLimit: z.number().int().min(1).max(MAX_PR_MINING_LIMIT),
  })
  .refine((d) => d.reviewBranchMode !== 'custom' || d.reviewBranchPatterns.length > 0, {
    message: 'Custom branch targeting needs at least one branch pattern.',
    path: ['reviewBranchPatterns'],
  });
export type RepoDefaults = z.infer<typeof repoDefaultsSchema>;

/** The defaults before a workspace saves its own — the repo columns' own defaults. */
export const BUILT_IN_REPO_DEFAULTS: RepoDefaults = {
  newRepoEnabled: false,
  reviewTriggerMode: 'on_open_and_commit',
  reviewCheckMode: 'advisory',
  reviewBranchMode: 'default_only',
  reviewBranchPatterns: [],
  reviewDependencyPrs: false,
  prMiningLimit: DEFAULT_PR_MINING_LIMIT,
};

/** The settings a newly registered repo takes from its workspace's defaults. */
export function newRepoSettings(defaults: RepoDefaults) {
  return {
    reviewTriggerMode: defaults.reviewTriggerMode,
    reviewCheckMode: defaults.reviewCheckMode,
    reviewBranchMode: defaults.reviewBranchMode,
    reviewBranchPatterns:
      defaults.reviewBranchMode === 'custom' ? defaults.reviewBranchPatterns : [],
    reviewDependencyPrs: defaults.reviewDependencyPrs,
    prMiningLimit: defaults.prMiningLimit,
  };
}

/** A workspace's saved defaults. Implemented in `@repo/db`. */
export interface OrgRepoDefaultsRepository {
  /** The saved defaults, or the built-in ones (`saved: false`). */
  get(orgId: string): Promise<{ defaults: RepoDefaults; saved: boolean }>;
  /** Save (replace) the workspace's defaults. */
  put(orgId: string, defaults: RepoDefaults): Promise<RepoDefaults>;
}

/** More new repositories than this at once, and onboarding suggests mention-only. */
export const ONBOARDING_QUIET_REPOS = 10;

/**
 * The review mode onboarding starts on after an install: the one picked before
 * installing, else mention-only when the install brings in many repos (more than
 * {@link ONBOARDING_QUIET_REPOS}), else the workspace's default.
 */
export function suggestOnboardingMode(input: {
  picked: ReviewTriggerMode | null;
  newRepos: number;
  defaultMode: ReviewTriggerMode;
}): ReviewTriggerMode {
  if (input.picked) return input.picked;
  if (input.newRepos > ONBOARDING_QUIET_REPOS) return 'manual';
  return input.defaultMode;
}
