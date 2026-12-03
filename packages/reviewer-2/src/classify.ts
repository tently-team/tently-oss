/**
 * Mention intent classifier — the router for the conversational trigger.
 *
 * A `@tently …` PR comment can mean three things: run a review, answer a
 * question, or nothing at all (chatter). This is a single cheap model call that
 * picks one, so the worker can dispatch. Pure but for the injected model; the host
 * wraps that model with its cost/telemetry middleware.
 */
import { type LanguageModel, generateText } from 'ai';
import { MENTION_CLASSIFIER_SYSTEM } from './prompts.js';

/** What a `@tently` mention resolves to. */
export type MentionIntent = 'review' | 'answer' | 'ignore';

/**
 * Classify the text a commenter addressed to the bot into an intent. A bare
 * mention (no text) is `ignore`. The model is constrained to one word; an
 * unparseable reply falls back to `answer` — the commenter did address the bot,
 * so attempting a response beats silently dropping it.
 */
export async function classifyMention(
  model: LanguageModel,
  instruction: string,
): Promise<MentionIntent> {
  const trimmed = instruction.trim();
  if (!trimmed) {
    return 'ignore';
  }

  const { text } = await generateText({
    model,
    system: MENTION_CLASSIFIER_SYSTEM,
    prompt: `Comment addressed to the bot:\n"""\n${trimmed}\n"""\n\nReply with exactly one word: review, answer, or ignore.`,
    maxOutputTokens: 8,
  });

  const out = text.toLowerCase();
  if (out.includes('review')) return 'review';
  if (out.includes('ignore')) return 'ignore';
  if (out.includes('answer')) return 'answer';
  return 'answer';
}
