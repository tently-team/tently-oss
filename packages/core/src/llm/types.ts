/**
 * Model tiers, call attribution, and token usage.
 *
 * Declared in `core` (I/O-free) so pure logic (`reviewer`) and the worker can
 * depend on these without pulling in a provider SDK or the AI SDK. The concrete
 * model is built in `@repo/llm` (`getModel(tier)` → an AI SDK `LanguageModel`);
 * callers drive it with the AI SDK directly. There is no `LlmRouter` seam: the
 * one place model traffic is built is `@repo/llm`, and a provider swap is a
 * config change there.
 */

/**
 * The logical model tiers the product reasons about. `@repo/llm` maps each tier
 * to a concrete provider model slug via configuration — call sites pick a tier,
 * never a slug, so a model swap is a config change, not a code change.
 */
export type ModelTier = 'classification' | 'judge';

/** The long-running agents whose runs are grouped in observability backends. */
export type AgentName = 'reviewer' | 'indexer' | 'mention';

/** Attribution tags attached to every call for per-PR cost tracking in Langfuse. */
export interface CallAttribution {
  orgId?: string;
  repoId?: string;
  /**
   * Human-readable repo label (e.g. `owner/name`) for the trace name shown in
   * observability UIs. The ids (`repoId`, `orgId`) still ride in tags/metadata
   * for filtering — this is display-only, so it's fine to omit.
   */
  repoName?: string;
  /** PR number or identifier, when the call is part of a review. */
  pr?: string;
  /** Free-form label for the call site, e.g. 'review', 'mine-embed'. */
  operation?: string;
  /** The parent Langfuse trace id for this run, when tracing is enabled. */
  traceId?: string;
  /** Agent label used to group and filter runs in observability backends. */
  agent?: AgentName;
  /**
   * The review stage label for per-stage cost accounting — one of `plan`,
   * `investigate:<hypothesisId>`, `synthesize`, `verify`. Because `attribution`
   * is embedded on every recorded `LlmTraceEvent`, tagging a call with a stage
   * here is all that's needed for it to be attributable per-stage downstream
   * (see `@repo/core`'s `summarizeReview`) — no change to the cost sink.
   */
  stage?: string;
  /**
   * Free-form dashboard label, surfaced as a Langfuse trace tag (and metadata)
   * for filtering. Used to distinguish which reviewer produced a run
   * (e.g. `reviewer-2`, `reviewer:orchestrated`) so each run is easy to isolate
   * in the observability UI. Optional and display-only.
   */
  label?: string;
}

/**
 * Token usage broken out so cache reads and writes are priced correctly.
 * `inputTokens` is the uncached remainder of the prompt; `cachedInputTokens`
 * (cache reads) is counted separately; `cacheWriteTokens` is the part of
 * `inputTokens` that also wrote a cache entry (billed at a premium).
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Subset of `inputTokens` written to the prompt cache. Absent = none reported. */
  cacheWriteTokens?: number;
}
