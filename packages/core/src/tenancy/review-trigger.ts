/**
 * Per-repo review *trigger* targeting for the PR review gate.
 *
 * Branch targeting (`branch-targeting.ts`) answers "which base branches get
 * reviewed"; this module answers the orthogonal question "on which PR events do
 * we auto-review at all". The two gates compose — an automatic review happens
 * only when both say yes. Like branch targeting, this is a pure config shape plus
 * one predicate, consumed by the webhook→job mapper (`@repo/github`) so the
 * decision stays I/O-free and replayable in `bench`.
 *
 * Scope note: this gates *automatic* review only. A manual `@tently review`
 * mention bypasses it (explicit human intent wins), and decision extraction /
 * indexing never consult it.
 */
import { z } from 'zod';

/**
 * When a repo auto-triggers a PR review:
 * - `on_open_and_commit` — on PR open/reopen **and** every new commit
 *   (`synchronize`). The pre-config behavior, and the default so nothing
 *   regresses.
 * - `on_open` — only when a PR is opened or reopened; pushes to an open PR do
 *   not re-review. Cheaper; the reviewer runs once per PR unless re-triggered.
 * - `manual` — never auto-review; a review runs only when someone mentions
 *   `@tently review` on the PR.
 */
export const reviewTriggerModeSchema = z.enum(['on_open', 'on_open_and_commit', 'manual']);
export type ReviewTriggerMode = z.infer<typeof reviewTriggerModeSchema>;

/** The trigger mode a freshly onboarded repo starts on (preserves prior behavior). */
export const DEFAULT_REVIEW_TRIGGER_MODE: ReviewTriggerMode = 'on_open_and_commit';

/**
 * The PR actions that can auto-trigger a review. `opened`/`reopened` are "open"
 * events; `synchronize` is a new commit pushed to an open PR. (`closed` never
 * reviews — it mines decisions when merged.) Kept as a local union so `core`
 * needn't depend on `@repo/github`'s wider `ParsedPullRequestAction`; the mapper
 * narrows to this before calling {@link shouldReviewOnEvent}.
 */
export type ReviewTriggerAction = 'opened' | 'reopened' | 'synchronize';

/**
 * The trigger gate: does a `pull_request` `action` auto-trigger a review under
 * this repo's `mode`? Pure, so `@repo/github`'s mapper can call it and `bench`
 * can replay it.
 *
 * - `manual` → never (only a `@tently review` mention triggers).
 * - `on_open` → open/reopen only; a `synchronize` push does not re-review.
 * - `on_open_and_commit` → every reviewable action.
 */
export function shouldReviewOnEvent(action: ReviewTriggerAction, mode: ReviewTriggerMode): boolean {
  switch (mode) {
    case 'manual':
      return false;
    case 'on_open':
      return action !== 'synchronize';
    case 'on_open_and_commit':
      return true;
  }
}
