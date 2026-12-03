import type { ModelTier } from '@repo/core';
import { type LlmConfigFile, loadLlmConfigFile } from './config-file.js';

/** OpenRouter reasoning-token effort levels (see reasoning-tokens docs). */
export type ReasoningEffort = 'xhigh' | 'high' | 'medium' | 'low' | 'minimal' | 'none';

const REASONING_EFFORTS = new Set<ReasoningEffort>([
  'xhigh',
  'high',
  'medium',
  'low',
  'minimal',
  'none',
]);

/**
 * LLM layer configuration, read from the environment. The tier→slug mapping is
 * overridable so a model swap never touches code. Defaults target the plan's
 * cheap-model-does-90% economics: Haiku for classification, Sonnet for the judge.
 */
export interface LlmConfig {
  openRouterApiKey: string | undefined;
  /**
   * Backup platform key (`OPENROUTER_API_KEY_FALLBACK`), used when ours is
   * rejected, out of credits or rate limited (`failover.ts`). Best kept on a
   * separate OpenRouter account with its own billing.
   */
  openRouterFallbackApiKey: string | undefined;
  openRouterBaseUrl: string;
  /** Sent to OpenRouter for attribution/analytics on their dashboard. */
  appUrl: string | undefined;
  appTitle: string;
  models: Record<ModelTier, string>;
  /**
   * Reasoning-token effort per tier, forwarded to OpenRouter (`reasoning.effort`).
   * `undefined` sends no reasoning param and leaves the model at its provider
   * default. The judge (Sonnet 5.5) defaults to `'medium'` — see
   * `DEFAULT_REASONING` for the calibration rationale. Override per tier with
   * `LLM_REASONING_JUDGE` / `LLM_REASONING_CLASSIFICATION`.
   */
  reasoningEffort: Record<ModelTier, ReasoningEffort | undefined>;
  /**
   * Sampling temperature per tier. `undefined` sends no `temperature` param and
   * leaves the model at its provider default (1.0 for Anthropic). Override with
   * `LLM_TEMPERATURE_CLASSIFICATION` / `LLM_TEMPERATURE_JUDGE`; see
   * {@link DEFAULT_TEMPERATURE} for why classification pins 0.
   */
  temperature: Record<ModelTier, number | undefined>;
  /**
   * Emit Anthropic `cache_control` breakpoints (system + final message) so the
   * agent loop re-reads its prefix at 0.1x input price. On by default; set
   * `LLM_PROMPT_CACHE=false` to disable. No-op for non-Anthropic models.
   */
  promptCache: boolean;
  /**
   * Model context window (input + output tokens) per tier, used by the
   * pre-flight budget guard (`checkContextBudget` in `@repo/core`) run before
   * every model call in `buildLanguageModel`. Defaults assume Claude models
   * (200k). Override per tier with `LLM_CONTEXT_WINDOW_CLASSIFICATION` /
   * `LLM_CONTEXT_WINDOW_JUDGE` if a swapped-in model has a different window.
   */
  contextWindow: Record<ModelTier, number>;
  /** Embedding model + geometry + price. See `embedder.ts`. */
  embedding: EmbeddingConfig;
}

/**
 * Where embeddings are computed. `local` runs a small open-source model in
 * process via Transformers.js (no key, no network, no cost) and is the default;
 * `openrouter` calls a hosted embeddings model through OpenRouter (needs a key,
 * and depends on that account's provider routing — historically fragile).
 */
export type EmbeddingProvider = 'local' | 'openrouter';

/**
 * Configuration for the text→vector embedder. The model + provider are
 * deliberately configurable so the embeddings backend can be swapped without
 * touching code. `dimension` must match the `vector(N)` column decisions are
 * stored in (1536 today); a local model with a smaller native dimension is
 * zero-padded up to it (exact for cosine similarity).
 */
export interface EmbeddingConfig {
  /** Where embeddings run — local (default) or via OpenRouter. */
  provider: EmbeddingProvider;
  /**
   * Model identifier. For `local`, a Transformers.js model id
   * (e.g. `Xenova/bge-small-en-v1.5`); for `openrouter`, a provider slug
   * (e.g. `openai/text-embedding-3-small`).
   */
  model: string;
  /** Fixed output vector length. Must match the decisions `vector(N)` column. */
  dimension: number;
  /** USD per 1M input tokens billed for embeddings (0 for local). */
  pricePerMillion: number;
}

const DEFAULT_MODELS: Record<ModelTier, string> = {
  classification: 'anthropic/claude-haiku-4.5',
  judge: 'anthropic/claude-sonnet-5.5',
};

/**
 * Default reasoning effort per tier. The judge defaults to `'medium'`: Sonnet 5
 * respects effort strictly (especially at the low end) and risks under-thinking
 * judgment-heavy calls like plan/verify at `'low'`, while its `'medium'` is
 * comparable to Sonnet 4.6 at `'high'` — so `'medium'` buys back the reasoning
 * depth without the provider-default `'high'` cost. Sonnet 5.5 recalibrates the
 * levels; `'medium'` is Anthropic's starting point for multistep tool use and
 * held on the regression fixture (see `llm.config.json`). Classification is left
 * unset (Haiku, single-shot — no reasoning param).
 */
const DEFAULT_REASONING: Record<ModelTier, ReasoningEffort | undefined> = {
  classification: undefined,
  judge: 'medium',
};

/**
 * Default sampling temperature per tier.
 *
 * `classification` pins **0**. Every caller on that tier is an extraction or
 * classification task filling a fixed zod schema (decision mining, mention
 * intent) — there is one correct answer and no value in sampling diversity. The
 * provider default of 1.0 was in force here until now, which made the miner
 * non-deterministic: the same document could yield different decisions, and
 * different self-reported `confidence` scores, run to run. That both hurts
 * precision (a marginal candidate crosses the auto-accept threshold on luck) and
 * makes the mining benchmark unreproducible, so no prompt change could be
 * honestly attributed.
 *
 * `judge` pins **0** as well. Only `@repo/reviewer-2` was passing an explicit
 * temperature (`AgentLoop` defaults to 0); the orchestrated and single-loop
 * reviewers in `@repo/reviewer` set none, so every plan/investigate/synthesize/
 * verify call was running at the provider default of 1.0. These are judgment
 * calls against a fixed rubric, not creative writing — sampling variance there
 * shows up as a review that flags a finding on one run and misses it on the
 * next, and it makes the review benchmark unreproducible for the same reason it
 * made the mining benchmark unreproducible.
 *
 * Measured directly: judging 25 mined decisions on Sonnet at the 1.0 default and
 * at 0 gave the same aggregate score but *different* individual verdicts, and
 * repeated runs at 0 were near-identical while the 1.0 run was not
 *. Raise either tier with
 * `LLM_TEMPERATURE_CLASSIFICATION` / `LLM_TEMPERATURE_JUDGE` — values above ~0.3
 * are not appropriate for either of these workloads.
 */
const DEFAULT_TEMPERATURE: Record<ModelTier, number | undefined> = {
  classification: 0,
  judge: 0,
};

/** Default context window per tier. Both default to 200k (Claude models). */
const DEFAULT_CONTEXT_WINDOW: Record<ModelTier, number> = {
  classification: 200_000,
  judge: 200_000,
};

/**
 * Defaults target a local BGE model: `bge-small-en-v1.5` (384 native dims,
 * zero-padded to the 1536 decisions column) run in process at zero cost. This
 * keeps embeddings off any hosted provider by default.
 */
const DEFAULT_EMBEDDING: EmbeddingConfig = {
  provider: 'local',
  model: 'Xenova/bge-small-en-v1.5',
  dimension: 1536,
  pricePerMillion: 0,
};

/**
 * Build the LLM config.
 *
 * Precedence is **environment → `llm.config.json` → built-in default**, per
 * value. The file is the reviewable home for tuning (see `config-file.ts` for
 * why); the environment stays available so one deploy can differ without a code
 * change, and secrets never leave it.
 *
 * `file` is injectable so tests can exercise precedence without touching disk.
 */
export function loadLlmConfig(
  env: NodeJS.ProcessEnv = process.env,
  file: LlmConfigFile | null = loadLlmConfigFile(),
): LlmConfig {
  const tier = <K extends keyof NonNullable<NonNullable<LlmConfigFile['tiers']>['judge']>>(
    name: ModelTier,
    key: K,
  ) => file?.tiers?.[name]?.[key];

  return {
    openRouterApiKey: env.OPENROUTER_API_KEY,
    openRouterFallbackApiKey: env.OPENROUTER_API_KEY_FALLBACK || undefined,
    openRouterBaseUrl: env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1',
    appUrl: env.OPENROUTER_APP_URL,
    appTitle: env.OPENROUTER_APP_TITLE ?? 'Tently',
    models: {
      classification:
        env.LLM_MODEL_CLASSIFICATION ??
        tier('classification', 'model') ??
        DEFAULT_MODELS.classification,
      judge: env.LLM_MODEL_JUDGE ?? tier('judge', 'model') ?? DEFAULT_MODELS.judge,
    },
    reasoningEffort: {
      classification: parseReasoningEffort(
        env.LLM_REASONING_CLASSIFICATION,
        // `null` in the file means "send none", which is distinct from the key
        // being absent (fall back to the built-in default).
        fromFile(tier('classification', 'reasoningEffort'), DEFAULT_REASONING.classification),
      ),
      judge: parseReasoningEffort(
        env.LLM_REASONING_JUDGE,
        fromFile(tier('judge', 'reasoningEffort'), DEFAULT_REASONING.judge),
      ),
    },
    temperature: {
      classification: parseTemperature(
        env.LLM_TEMPERATURE_CLASSIFICATION,
        fromFile(tier('classification', 'temperature'), DEFAULT_TEMPERATURE.classification),
      ),
      judge: parseTemperature(
        env.LLM_TEMPERATURE_JUDGE,
        fromFile(tier('judge', 'temperature'), DEFAULT_TEMPERATURE.judge),
      ),
    },
    // Default on; only 'false' disables it.
    promptCache: env.LLM_PROMPT_CACHE !== 'false' && (file?.promptCache ?? true),
    contextWindow: {
      classification: parsePositiveInt(
        env.LLM_CONTEXT_WINDOW_CLASSIFICATION,
        tier('classification', 'contextWindow') ?? DEFAULT_CONTEXT_WINDOW.classification,
      ),
      judge: parsePositiveInt(
        env.LLM_CONTEXT_WINDOW_JUDGE,
        tier('judge', 'contextWindow') ?? DEFAULT_CONTEXT_WINDOW.judge,
      ),
    },
    embedding: {
      provider:
        env.LLM_EMBEDDING_PROVIDER === 'openrouter'
          ? 'openrouter'
          : ((env.LLM_EMBEDDING_PROVIDER === 'local' ? 'local' : file?.embedding?.provider) ??
            'local'),
      model: env.LLM_MODEL_EMBEDDING ?? file?.embedding?.model ?? DEFAULT_EMBEDDING.model,
      dimension: parsePositiveInt(
        env.LLM_EMBEDDING_DIM,
        file?.embedding?.dimension ?? DEFAULT_EMBEDDING.dimension,
      ),
      pricePerMillion: parseNonNegativeFloat(
        env.LLM_EMBEDDING_PRICE_PER_MILLION,
        file?.embedding?.pricePerMillion ?? DEFAULT_EMBEDDING.pricePerMillion,
      ),
    },
  };
}

/**
 * Resolve a file value that distinguishes "explicitly none" from "not set".
 * `null` in the file is a deliberate "send no parameter"; `undefined` (key
 * absent) falls through to the built-in default.
 */
function fromFile<T>(value: T | null | undefined, fallback: T | undefined): T | undefined {
  if (value === null) return undefined;
  return value ?? fallback;
}

/**
 * Parse a reasoning-effort env var against the allowed set. Empty/unset or the
 * literal `'default'` yields the tier default; an unrecognized value also falls
 * back (rather than forwarding a bad param to the provider).
 */
function parseReasoningEffort(
  raw: string | undefined,
  fallback: ReasoningEffort | undefined,
): ReasoningEffort | undefined {
  if (raw === undefined || raw === '' || raw === 'default') return fallback;
  const normalized = raw.toLowerCase();
  return REASONING_EFFORTS.has(normalized as ReasoningEffort)
    ? (normalized as ReasoningEffort)
    : fallback;
}

/**
 * Parse a temperature env var. Empty/unset or the literal `'default'` yields the
 * tier default; `'none'` explicitly sends no temperature (provider default).
 * Out-of-range or unparseable values fall back rather than forwarding a param
 * the provider would reject. Accepts [0, 2] — the range Anthropic and OpenAI
 * both honour.
 */
function parseTemperature(
  raw: string | undefined,
  fallback: number | undefined,
): number | undefined {
  if (raw === undefined || raw === '' || raw === 'default') return fallback;
  if (raw === 'none') return undefined;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n >= 0 && n <= 2 ? n : fallback;
}

/** Parse a positive integer env var, falling back on empty/invalid/non-positive input. */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Parse a non-negative float env var, falling back on empty/invalid/negative input. */
function parseNonNegativeFloat(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Whether the router can make real calls. When false, callers should expect a NoopRouter. */
export function isLlmConfigured(config: LlmConfig): boolean {
  return Boolean(config.openRouterApiKey);
}
