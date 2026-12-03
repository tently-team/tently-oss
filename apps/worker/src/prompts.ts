/**
 * Prompt loading for the worker.
 *
 * - **Review** prompts are owned by `@repo/reviewer` (`prompts/*.md`): the
 *   original single-loop prompt (`review`) plus the four orchestrated-review role
 *   prompts, selected by `REVIEWER_MODE` in `handlers/review-pr.ts`.
 * - **Mining** prompts + their file-prep helpers now live in `@repo/llm`
 *   (`loadMiningPrompts`, `preparePrompt`), so the worker's repo miner, the API's
 *   doc-import route, and the bench all run the *same* prompt. They are re-exported
 *   here so every existing `./prompts.js` import site is unchanged.
 *
 * These loaders are injected into handlers, so tests pass static strings and never
 * touch the filesystem.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  type MiningPrompts,
  loadMiningPrompts,
  loadServiceDetectionPrompt,
  preparePrompt,
  stripPromptChangelog,
  stripPromptHeader,
} from '@repo/llm';

// Re-export the shared mining surface so importers keep using './prompts.js'.
export {
  loadMiningPrompts,
  loadServiceDetectionPrompt,
  preparePrompt,
  stripPromptChangelog,
  stripPromptHeader,
};
export type { MiningPrompts };
export type LoadMiningPrompts = () => Promise<MiningPrompts>;
export type LoadServiceDetectionPrompt = () => Promise<string>;

export interface ReviewPrompts {
  /** The original single-loop reviewer's system prompt (`review-system.md`). */
  review: string;
  /** Orchestrated planner stage (`plan-system.md`). */
  plan: string;
  /** Orchestrated investigator stage (`investigate-system.md`). */
  investigate: string;
  /** Orchestrated synthesis stage (`synthesize-system.md`). */
  synthesize: string;
  /** Orchestrated clean-context verifier (`verify-system.md`). */
  verify: string;
}

export type LoadReviewPrompts = () => Promise<ReviewPrompts>;

/** Resolve a path relative to this module (works from both `src/` and `dist/`). */
function here(relative: string): string {
  return fileURLToPath(new URL(relative, import.meta.url));
}

/** Resolve a path under `@repo/reviewer`'s `prompts/` dir. */
function reviewerPrompt(name: string): string {
  return here(`../../../packages/reviewer/prompts/${name}`);
}

/** Load every reviewer system prompt from `@repo/reviewer`'s `prompts/` dir. */
export const loadReviewPrompts: LoadReviewPrompts = async () => {
  const [review, plan, investigate, synthesize, verify] = await Promise.all([
    readFile(reviewerPrompt('review-system.md'), 'utf8'),
    readFile(reviewerPrompt('plan-system.md'), 'utf8'),
    readFile(reviewerPrompt('investigate-system.md'), 'utf8'),
    readFile(reviewerPrompt('synthesize-system.md'), 'utf8'),
    readFile(reviewerPrompt('verify-system.md'), 'utf8'),
  ]);
  return {
    review: preparePrompt(review),
    plan: preparePrompt(plan),
    investigate: preparePrompt(investigate),
    synthesize: preparePrompt(synthesize),
    verify: preparePrompt(verify),
  };
};
