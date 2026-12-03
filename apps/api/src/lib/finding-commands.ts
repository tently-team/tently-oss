import type { FindingFeedbackSignal, FindingState } from '@repo/core';
import type { FindingCommand, ReactionContent } from '@repo/github';

/**
 * The effect a reviewer's `/tently <cmd>` reply has on the finding it targets:
 * the lifecycle state to move it to, the feedback signal to record (which folds
 * into the cited decision's accept-rate, §2.6), and the emoji to ack the command
 * with on GitHub.
 *
 * The signal is always a thumbs opinion (never a bare DISMISSED/RESOLVED), so it
 * both surfaces as the finding's `feedback` and calibrates the decision; the
 * `state` move is applied separately when it differs from the current POSTED.
 */
export interface FindingCommandEffect {
  /** Thumbs reaction recorded via `recordFeedback` (feeds accept-rate + surfaces on the finding). */
  signal: Extract<FindingFeedbackSignal, 'THUMBS_UP' | 'THUMBS_DOWN'>;
  /** Target lifecycle state. `POSTED` means "leave it posted" (no move). */
  state: FindingState;
  /** GitHub reaction acknowledging the applied command. */
  reaction: ReactionContent;
}

/**
 * Map a command to its effect. The mapping (documented in the api README):
 *
 * - `accept`   → RESOLVED + 👍  — the finding was right and has been addressed.
 * - `dismiss`  → DISMISSED + 👎 — not a real issue.
 * - `override` → DISMISSED + 👎 — proceeding despite the finding (acked with 🚀).
 * - `flag`     → stays POSTED + 👎 — flagged for attention, not yet resolved (acked with 👀).
 */
export function effectForCommand(command: FindingCommand): FindingCommandEffect {
  switch (command) {
    case 'accept':
      return { signal: 'THUMBS_UP', state: 'RESOLVED', reaction: '+1' };
    case 'dismiss':
      return { signal: 'THUMBS_DOWN', state: 'DISMISSED', reaction: '-1' };
    case 'override':
      return { signal: 'THUMBS_DOWN', state: 'DISMISSED', reaction: 'rocket' };
    case 'flag':
      return { signal: 'THUMBS_DOWN', state: 'POSTED', reaction: 'eyes' };
  }
}
