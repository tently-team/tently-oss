/**
 * Per-repo branch targeting for the PR review gate.
 *
 * Which pull requests Tently reviews is decided by the PR's *base* branch (the
 * branch it merges into). This module owns the config shape and the single pure
 * predicate that answers "does a PR into this branch get reviewed?" — used by the
 * webhook→job mapper (`@repo/github`) so the decision stays I/O-free and testable.
 *
 * Scope note: this gates *review* only. Decision extraction still mines every
 * merged PR, and indexing still clones the default branch — neither consults this.
 */
import { z } from 'zod';

/**
 * How a repo picks the base branches it reviews:
 * - `default_only` — only PRs targeting the repo's default branch (the default).
 * - `all` — every base branch (the pre-targeting behavior).
 * - `custom` — the default branch plus any branch matching `patterns`.
 */
export const reviewBranchModeSchema = z.enum(['default_only', 'all', 'custom']);
export type ReviewBranchMode = z.infer<typeof reviewBranchModeSchema>;

/** The mode a freshly onboarded repo starts on. */
export const DEFAULT_REVIEW_BRANCH_MODE: ReviewBranchMode = 'default_only';

/**
 * A repo's branch-targeting config. zod-first: validates the settings API input,
 * feeds the OpenAPI spec, and types the stored columns. `patterns` are glob
 * patterns (see {@link matchesBranchGlob}); they only apply in `custom` mode, and
 * `custom` requires at least one so a repo can't select "custom" yet match nothing
 * but its default branch by accident.
 */
export const repoBranchConfigSchema = z
  .object({
    mode: reviewBranchModeSchema,
    // Per-pattern length is bounded (not just the array): the matcher compiles
    // each pattern to a RegExp that runs in the shared webhook event loop, so an
    // unbounded pattern is an availability risk. 200 chars is well past any real
    // branch name / glob.
    patterns: z.array(z.string().trim().min(1).max(200)).max(50),
  })
  .refine((c) => c.mode !== 'custom' || c.patterns.length > 0, {
    message: 'Custom branch targeting needs at least one branch pattern.',
    path: ['patterns'],
  });
export type RepoBranchConfig = z.infer<typeof repoBranchConfigSchema>;

/**
 * Compile a branch glob to an anchored RegExp. Supports two wildcards over the
 * `/`-segmented ref name: `*` matches within one segment (`release/*` → `release/1.2`
 * but not `release/1.2/rc`), `**` matches across segments (`release/**` → both).
 * Every other character is matched literally (regex metachars are escaped).
 *
 * A run of consecutive `*` is consumed as a single token so a pattern like
 * `****` can't compile to adjacent `.*.*` groups — those backtrack
 * catastrophically (ReDoS) against a non-matching ref, and this matcher runs in
 * the shared webhook event loop. A run of 2+ is `**` (cross-segment) → one `.*`;
 * a lone `*` stays within a segment → one `[^/]*`. Collapsing runs guarantees no
 * two quantifiers are ever adjacent, so matching stays linear.
 */
function branchGlobToRegExp(pattern: string): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      let stars = 1;
      while (pattern[i + 1] === '*') {
        stars++;
        i++;
      }
      out += stars >= 2 ? '.*' : '[^/]*';
    } else if (/[.+?^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

/** True when `ref` matches the branch glob `pattern` (see {@link branchGlobToRegExp}). */
export function matchesBranchGlob(pattern: string, ref: string): boolean {
  return branchGlobToRegExp(pattern).test(ref);
}

/**
 * The PR review gate: does a pull request into `baseRef` get reviewed?
 *
 * The default branch is always reviewable — `custom` mode adds branches, it can't
 * silence the default (add it to `patterns` is a no-op; there is no way to opt the
 * default branch out, by design). Pure: no I/O, so `@repo/github`'s mapper can call
 * it and `bench` can replay it.
 */
export function shouldReviewBase(
  baseRef: string,
  defaultBranch: string,
  config: RepoBranchConfig,
): boolean {
  switch (config.mode) {
    case 'all':
      return true;
    case 'default_only':
      return baseRef === defaultBranch;
    case 'custom':
      return (
        baseRef === defaultBranch || config.patterns.some((p) => matchesBranchGlob(p, baseRef))
      );
  }
}
