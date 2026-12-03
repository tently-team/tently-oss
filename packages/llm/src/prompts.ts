/**
 * Mining prompt loading — the single home for the decision-mining prompts
 * (`prompts/mine-*.md`) and the file-preparation helpers, so every consumer runs
 * the *same* prompt: the worker's repo miner, the API's doc-import route, and the
 * bench. Prompt files live beside this module (CLAUDE.md §5) and are read at
 * runtime; `@repo/llm` already does I/O (config files, provider calls), so this
 * is the right layer for it.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export interface MiningPrompts {
  /** Extracts decisions from a markdown doc (ADR, CLAUDE.md, rules file, PRD, spec). */
  markdown: string;
  /** Extracts decisions from a merged PR (title/body/discussion/diff summary). */
  pr: string;
  /** Second opinion over the candidates the miners produced (bench-pinned). */
  judge: string;
}

/** Resolve a path under this package's `prompts/` dir (works from `src/` and `dist/`). */
function promptPath(name: string): string {
  return fileURLToPath(new URL(`../prompts/${name}`, import.meta.url));
}

/**
 * Strip a single leading `<!-- ... -->` HTML-comment block — human-facing file
 * documentation (ownership, bench notes) that must never reach the model.
 */
export function stripPromptHeader(raw: string): string {
  const match = /^\s*<!--[\s\S]*?-->\s*/.exec(raw);
  return match ? raw.slice(match[0].length).trim() : raw.trim();
}

/**
 * Strip a trailing `## Changelog` section (and everything after) — CLAUDE.md §5
 * requires a changelog, but shipping the prompt's own version history on every
 * call is noise at best and narrates rejected instructions at worst.
 */
export function stripPromptChangelog(raw: string): string {
  const match = /^#{1,6}[ \t]+changelog[ \t]*$/im.exec(raw);
  return match ? raw.slice(0, match.index).trim() : raw.trim();
}

/** Everything that must be removed before a prompt file becomes a system prompt. */
export function preparePrompt(raw: string): string {
  return stripPromptChangelog(stripPromptHeader(raw));
}

/** Load and prepare a single mining prompt by file name (e.g. `mine-markdown.md`). */
export async function loadMiningPrompt(name: string): Promise<string> {
  return preparePrompt(await readFile(promptPath(name), 'utf8'));
}

/** Load and prepare the service-detection prompt (`detect-services.md`). */
export async function loadServiceDetectionPrompt(): Promise<string> {
  return loadMiningPrompt('detect-services.md');
}

/** Load and prepare all three mining prompts. */
export async function loadMiningPrompts(): Promise<MiningPrompts> {
  const [markdown, pr, judge] = await Promise.all([
    loadMiningPrompt('mine-markdown.md'),
    loadMiningPrompt('mine-pr.md'),
    loadMiningPrompt('mine-judge.md'),
  ]);
  return { markdown, pr, judge };
}
