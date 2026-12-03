/**
 * Dependency-update PRs (Dependabot, Renovate, …) and whether a repo auto-reviews them.
 *
 * A version bump carries no design decision to check, and bots open them in bulk,
 * so reviewing them by default is noise and spend. Off by default; a repo can opt
 * in from its settings. Like the trigger gate, this is a pure predicate consumed by
 * the webhook→job mapper (`@repo/github`), and it gates *automatic* review only: a
 * `@tently review` mention on a dependency PR still reviews it, and decision
 * extraction / indexing never consult it.
 */

/** Whether a freshly onboarded repo auto-reviews dependency-update PRs. */
export const DEFAULT_REVIEW_DEPENDENCY_PRS = false;

/** Bot accounts that open dependency-update PRs, lowercased. */
const DEPENDENCY_BOTS = new Set([
  'dependabot[bot]',
  'dependabot-preview[bot]',
  'renovate[bot]',
  'renovate-bot',
  'depfu[bot]',
  'snyk-bot',
  'pyup-bot',
  'greenkeeper[bot]',
  'mend-bolt-for-github[bot]',
]);

/**
 * Head-branch prefixes the update tools use by default. Catches a self-hosted
 * Renovate or Dependabot that pushes under a regular account. Trusted only for a
 * branch in the repo itself: anyone can name a fork branch `renovate/x`.
 */
const DEPENDENCY_BRANCH_PREFIXES = ['dependabot/', 'renovate/'];

export interface DependencyPrSignals {
  /** The PR author's GitHub login; null when the payload didn't carry one. */
  authorLogin: string | null;
  /** The PR's head branch. */
  headRef: string;
  /** The head branch lives in the PR's own repo (not a fork). */
  headInRepo: boolean;
}

/**
 * Is this PR a dependency update: opened by an update bot, or on the tools' branch
 * naming in the repo itself (a fork's branch name proves nothing)?
 */
export function isDependencyUpdatePr({
  authorLogin,
  headRef,
  headInRepo,
}: DependencyPrSignals): boolean {
  if (authorLogin && DEPENDENCY_BOTS.has(authorLogin.toLowerCase())) return true;
  return headInRepo && DEPENDENCY_BRANCH_PREFIXES.some((prefix) => headRef.startsWith(prefix));
}
