/**
 * Per-repo PR *check* mode — how the reviewer's GitHub Check Run concludes, and
 * therefore whether a review can gate a merge.
 *
 * Orthogonal to branch/trigger targeting (which decide *whether* a review runs):
 * this decides what the completed check *says*. Kept as a config shape here; the
 * worker owns the mapping onto GitHub's `CheckRunConclusion` (that vocabulary
 * lives in `@repo/github`, not core).
 */
import { z } from 'zod';

/**
 * How a completed review concludes its Check Run:
 * - `advisory` — never blocks: a clean PR is `success`, any findings are
 *   `neutral` (informational). Branch protection treats both as passing. This is
 *   the default, matching the "AI review is advice, humans gate merges" norm.
 * - `blocking` — a HIGH/CRITICAL finding concludes `action_required`, which gates
 *   the merge when the Tently check is required; lesser findings stay `neutral`.
 */
export const reviewCheckModeSchema = z.enum(['advisory', 'blocking']);
export type ReviewCheckMode = z.infer<typeof reviewCheckModeSchema>;

/** The check mode a freshly onboarded repo starts on — advisory (never blocks). */
export const DEFAULT_REVIEW_CHECK_MODE: ReviewCheckMode = 'advisory';
