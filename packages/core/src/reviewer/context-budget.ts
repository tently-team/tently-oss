/**
 * Context-budget engine — deterministic, no-I/O token accounting for the
 * reviewer's LLM calls.
 *
 * Two layers live in this one module because both `@repo/llm` and
 * `@repo/reviewer` need them without depending on each other:
 *
 *   1. **Assembly** (`estimateTokens`, `truncateToTokens`, `assembleContext`) —
 *      given a set of named text components each with its own token ceiling
 *      (system prompt, preamble, diff, per-file diff chunks, prior decisions),
 *      truncate whichever ones overflow their ceiling and join the result in
 *      input order. Truncation is never silent: an overflowing component gets
 *      an explicit in-band marker naming how many tokens were dropped and from
 *      where, so a reviewer reading the assembled prompt (or a human debugging
 *      a bad verdict) can see exactly what was cut rather than guessing.
 *
 *   2. **Pre-flight guard** (`checkContextBudget`, `ContextBudgetExceeded`) — a
 *      last-mile check run immediately before every model call: does
 *      `estimatedInputTokens + maxOutputTokens` fit under a safety-margined
 *      fraction of the model's context window? This is what turns a provider
 *      400 (context length exceeded) — discovered mid-call, after the network
 *      round trip has already started — into a synchronous, typed throw the
 *      caller can catch and handle (e.g. drop a hypothesis, shrink a turn)
 *      before spending a request.
 *
 * `estimateTokens` is deliberately crude (~4 chars/token, no real tokenizer):
 * it needs to be cheap, synchronous, and dependency-free so it can run in
 * `core` (zero I/O) and on every call in the hot path. It is a budget guard,
 * not a billing figure — actual cost accounting uses the provider's real
 * usage numbers (see `@repo/core`'s `llm/pricing.ts`).
 */

/**
 * Cheap, deterministic token estimate: ~4 characters per token, rounded up.
 * Never calls a real tokenizer — this is a budget-guard heuristic, not a
 * billing figure. Empty string estimates to 0 tokens.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

/** One named piece of context to include, with its own token ceiling. */
export interface ContextComponent {
  /** Human-readable label (also used in the truncation marker if this component overflows). */
  name: string;
  text: string;
  /** Max tokens this component may contribute; anything over is truncated. */
  maxTokens: number;
}

/** Per-component accounting for one assembled context, in input order. */
export interface AssembledComponent {
  name: string;
  /** Tokens in the (possibly truncated) text actually included. */
  tokens: number;
  truncated: boolean;
  /** Tokens dropped by truncation; 0 when `truncated` is false. */
  droppedTokens: number;
}

/** Result of assembling a set of `ContextComponent`s into one prompt-ready string. */
export interface AssembledContext {
  /** Every component's (possibly truncated) text, joined with `\n\n` in input order. */
  text: string;
  totalTokens: number;
  /** One entry per input component, in the same order. */
  components: AssembledComponent[];
}

/**
 * Truncate `text` to fit within `maxTokens`. Under budget, returns `text`
 * unchanged. Over budget, slices to `maxTokens * 4` characters and appends an
 * explicit marker naming `label` and the number of tokens dropped — truncation
 * is never silent, so a truncated component is always visible in the text
 * itself, not just in accounting metadata.
 */
export function truncateToTokens(
  text: string,
  maxTokens: number,
  label: string,
): { text: string; truncated: boolean; droppedTokens: number } {
  const originalTokens = estimateTokens(text);
  if (originalTokens <= maxTokens) {
    return { text, truncated: false, droppedTokens: 0 };
  }

  const droppedTokens = originalTokens - maxTokens;
  const sliced = text.slice(0, maxTokens * 4);
  const marker = `\n[…truncated ${droppedTokens} tokens from ${label}…]`;
  return { text: sliced + marker, truncated: true, droppedTokens };
}

/**
 * Assemble a list of context components into one prompt-ready string.
 * Truncates each component independently to its own `maxTokens` (via
 * `truncateToTokens`), then joins the resulting texts with `\n\n` in input
 * order — order is preserved because callers rely on it (e.g. system prompt
 * before preamble before diff). `totalTokens` is the estimate over the final
 * joined text (not the sum of per-component tokens, which would double-count
 * the `\n\n` separators).
 */
export function assembleContext(components: ContextComponent[]): AssembledContext {
  const assembled: AssembledComponent[] = [];
  const texts: string[] = [];

  for (const component of components) {
    const result = truncateToTokens(component.text, component.maxTokens, component.name);
    texts.push(result.text);
    assembled.push({
      name: component.name,
      tokens: estimateTokens(result.text),
      truncated: result.truncated,
      droppedTokens: result.droppedTokens,
    });
  }

  const text = texts.join('\n\n');
  return {
    text,
    totalTokens: estimateTokens(text),
    components: assembled,
  };
}

/**
 * Spec-default token ceilings per component kind. These are starting points,
 * not hard limits enforced anywhere in this module — callers building
 * `ContextComponent[]` pick ceilings (often these defaults) per call site.
 */
export const DEFAULT_CONTEXT_CEILINGS = {
  system: 2000,
  preamble: 4000,
  diff: 12000,
  diffPerFile: 2000,
  decisions: 2500,
} as const;

/**
 * Fraction of a model's context window the pre-flight guard budgets for input
 * + output combined. Deliberately under 1.0: it leaves a safety margin for the
 * estimate's imprecision (`estimateTokens` is a ~4-chars/token heuristic, not
 * an exact count) and for provider-side overhead (message formatting, tool
 * schemas) that isn't visible to this layer.
 */
export const DEFAULT_BUDGET_FRACTION = 0.85;

/**
 * Thrown by `checkContextBudget` when a call would exceed its context-window
 * budget. Carries the raw numbers that produced the verdict so a caller (or a
 * log line) can explain exactly why, without re-deriving them.
 */
export class ContextBudgetExceeded extends Error {
  readonly estimatedInputTokens: number;
  readonly maxOutputTokens: number;
  readonly contextLimit: number;
  readonly budgetFraction: number;

  constructor(params: {
    estimatedInputTokens: number;
    maxOutputTokens: number;
    contextLimit: number;
    budgetFraction: number;
  }) {
    const { estimatedInputTokens, maxOutputTokens, contextLimit, budgetFraction } = params;
    const budget = Math.floor(budgetFraction * contextLimit);
    super(
      `Context budget exceeded: estimated input (${estimatedInputTokens}) + max output ` +
        `(${maxOutputTokens}) = ${estimatedInputTokens + maxOutputTokens} tokens exceeds the ` +
        `budget of ${budget} (${budgetFraction * 100}% of a ${contextLimit}-token context window).`,
    );
    this.name = 'ContextBudgetExceeded';
    this.estimatedInputTokens = estimatedInputTokens;
    this.maxOutputTokens = maxOutputTokens;
    this.contextLimit = contextLimit;
    this.budgetFraction = budgetFraction;
  }
}

/**
 * Pre-flight guard run immediately before every model call: throws
 * `ContextBudgetExceeded` when `estimatedInputTokens + maxOutputTokens`
 * exceeds `budgetFraction` (default `DEFAULT_BUDGET_FRACTION`) of
 * `contextLimit`. Returns void when within budget. This is what makes a
 * provider 400 (context length exceeded) impossible: the check is
 * synchronous and runs before any network call, so the caller catches a typed
 * error instead of an opaque HTTP failure mid-request.
 */
export function checkContextBudget(params: {
  estimatedInputTokens: number;
  maxOutputTokens: number;
  contextLimit: number;
  budgetFraction?: number;
}): void {
  const { estimatedInputTokens, maxOutputTokens, contextLimit } = params;
  const budgetFraction = params.budgetFraction ?? DEFAULT_BUDGET_FRACTION;
  const budget = budgetFraction * contextLimit;

  if (estimatedInputTokens + maxOutputTokens > budget) {
    throw new ContextBudgetExceeded({
      estimatedInputTokens,
      maxOutputTokens,
      contextLimit,
      budgetFraction,
    });
  }
}
