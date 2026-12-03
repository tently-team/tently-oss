/**
 * @repo/llm
 *
 * The one place model + embedding traffic is built. `buildLlmRouter` hands out a
 * cost-tracking `getModel(tier)` that callers drive with the AI SDK directly
 * (`generateText`/`generateObject`); `buildEmbedder` hands out an `Embedder`.
 * Cost attribution and model selection live here so a provider swap is a config
 * change, and every call is traced to a `CostSink` (Langfuse when configured).
 */
export const PACKAGE_NAME = '@repo/llm';

export {
  type LlmConfig,
  type EmbeddingConfig,
  type EmbeddingProvider,
  loadLlmConfig,
  isLlmConfigured,
} from './config.js';
export {
  buildLanguageModel,
  createOpenRouterProvider,
  noopLanguageModel,
} from './model.js';
export {
  type ResolveOrgApiKey,
  ORG_KEY_CACHE_TTL_MS,
  cachedOrgKeyResolver,
  lazyLanguageModel,
} from './org-key.js';
export { withAbortSignal } from './abort.js';
export {
  BACKUP_SERVED_METADATA,
  type FailoverReason,
  type FallbackKeyProblem,
  type KeyFailoverEvent,
  KEY_FAILURE_COOLDOWN_MS,
  PrimaryKeyBreaker,
  checkFallbackKey,
  failoverLanguageModel,
  failoverReason,
} from './failover.js';
export { LocalEmbedder, NoopEmbedder, OpenRouterEmbedder } from './embeddings.js';
export {
  buildLlmRouter,
  type BuildRouterResult,
  type BuildRouterOptions,
  type GetModel,
  buildEmbedder,
  type BuildEmbedderResult,
} from './factory.js';
export {
  type CostSink,
  type KeySource,
  type LlmTraceEvent,
  type TraceUsage,
  InMemoryCostSink,
  TraceUsageSink,
  LangfuseCostSink,
  MultiCostSink,
  buildCostSink,
} from './cost.js';
export { LLM_CONFIG_FILENAME, llmConfigFileSchema, loadLlmConfigFile } from './config-file.js';
export type { LlmConfigFile } from './config-file.js';
export { extractDecisions, DEFAULT_EXTRACTION_MAX_RETRIES } from './mining.js';
export { classifyServices } from './services.js';
export {
  type MiningPrompts,
  loadMiningPrompt,
  loadMiningPrompts,
  loadServiceDetectionPrompt,
  preparePrompt,
  stripPromptHeader,
  stripPromptChangelog,
} from './prompts.js';
