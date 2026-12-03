/**
 * Loading and validation for `llm.config.json` — the committed, reviewable home
 * for model tuning.
 *
 * ## Why a file rather than environment variables
 *
 * These values change what the product *does*. Pinning a temperature, moving a
 * tier to a different model, or raising reasoning effort measurably changes the
 * reviewer's findings and the miner's output, and both benchmarks pin their
 * committed results to them. That makes a change here the same kind of change as
 * a prompt edit: something a reviewer should see in a diff, with the reasoning
 * next to the value (CLAUDE.md §5 makes the same argument for prompts).
 *
 * Spread across `.env` they were invisible — a local `.env` silently ran the
 * judge at an effort level the checked-in `.env.example` disagreed with, and
 * nobody could see it. A committed file with the rationale beside each number
 * cannot drift that way.
 *
 * ## What still belongs in the environment
 *
 * Secrets, and only secrets: `OPENROUTER_API_KEY`, `LANGFUSE_*`. This file is
 * committed, so it must never hold one. {@link assertNoSecrets} enforces that at
 * load rather than trusting the convention.
 *
 * Every tuning value stays overridable by its environment variable, so a single
 * deploy can still differ without a code change. Precedence is env → file →
 * built-in default.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';

/** Filename looked for, walking up from the loader toward the repo root. */
export const LLM_CONFIG_FILENAME = 'llm.config.json';

/**
 * Keys that look like a leaked credential. Checked against the raw file text so
 * a secret cannot ride in under a key the schema would otherwise strip.
 */
const SECRET_KEY_PATTERN = /"[^"]*(api[_-]?key|secret|token|password|credential)[^"]*"\s*:/i;

/**
 * A tier's tuning. `null` for `reasoningEffort` means "send no reasoning
 * parameter" — distinct from omitting the key, which falls back to the built-in
 * default. That distinction matters: the classification tier must send *none*,
 * because Haiku rejects the parameter outright.
 */
const tierSchema = z.object({
  model: z.string().min(1).optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
  reasoningEffort: z
    .enum(['xhigh', 'high', 'medium', 'low', 'minimal', 'none'])
    .nullable()
    .optional(),
  contextWindow: z.number().int().positive().optional(),
});

/**
 * The file's shape. Every field is optional so a partial file is valid and
 * inherits the built-in defaults — a team that only wants to pin one model
 * writes three lines, not the whole document.
 *
 * Keys beginning with `//` are comments (the JSON convention for a format with
 * none) and are stripped before validation, so the rationale can live beside the
 * value it explains.
 */
export const llmConfigFileSchema = z.object({
  tiers: z
    .object({
      classification: tierSchema.optional(),
      judge: tierSchema.optional(),
    })
    .optional(),
  promptCache: z.boolean().optional(),
  embedding: z
    .object({
      provider: z.enum(['local', 'openrouter']).optional(),
      model: z.string().min(1).optional(),
      dimension: z.number().int().positive().optional(),
      pricePerMillion: z.number().nonnegative().optional(),
    })
    .optional(),
});

export type LlmConfigFile = z.infer<typeof llmConfigFileSchema>;

/** Recursively drop `//`-prefixed comment keys and `$schema`. */
function stripComments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripComments);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (key.startsWith('//') || key === '$schema') continue;
    out[key] = stripComments(v);
  }
  return out;
}

/**
 * Refuse to load a file containing anything that looks like a credential.
 *
 * The file is committed. A secret placed here would be published to whoever can
 * read the repo, and would keep working — so it would not be noticed. Failing
 * the load is loud, immediate, and impossible to ignore.
 */
export function assertNoSecrets(rawText: string, path: string): void {
  const match = SECRET_KEY_PATTERN.exec(rawText);
  if (match) {
    throw new Error(
      `${path} contains what looks like a secret (${match[0].trim()}). This file is committed — put credentials in .env instead.`,
    );
  }
}

/**
 * Walk up from `startDir` looking for the config file. Returns its parsed
 * contents, or `null` when there is none — an absent file is not an error, it
 * just means every value comes from the built-in defaults and the environment.
 */
export function loadLlmConfigFile(startDir: string = process.cwd()): LlmConfigFile | null {
  let dir = resolve(startDir);
  for (;;) {
    const candidate = join(dir, LLM_CONFIG_FILENAME);
    let text: string;
    try {
      text = readFileSync(candidate, 'utf8');
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
      continue;
    }

    assertNoSecrets(text, candidate);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`${candidate} is not valid JSON: ${(err as Error).message}`);
    }
    // Fail loudly on a malformed file rather than silently running defaults —
    // a typo'd tier name that quietly reverts the judge to a provider default
    // is exactly the invisible drift this file exists to prevent.
    return llmConfigFileSchema.parse(stripComments(parsed));
  }
}
