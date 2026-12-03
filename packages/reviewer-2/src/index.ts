/**
 * @repo/reviewer-2 — a faithful, standalone TypeScript/Vercel-AI-SDK port of the
 * original Python design-intent reviewer.
 *
 * The public surface mirrors the Python package's structure: an `AgenticReviewer`
 * orchestrator, an `AgentLoop` (a Vercel AI SDK `generateText` tool loop over an
 * injected model), the four `Tool`s, the port interfaces they run over, and the
 * Python-shaped `Finding`. This package depends only on `ai`; bridging it to a host
 * system (model, decision store, code graph, workspace, and the host's finding
 * type) is done by adapters OUTSIDE this package — see the package README.
 */

export {
  AgenticReviewer,
  buildUserMessage,
  diffPaths,
  renderChangedCode,
  renderDecisions,
} from './reviewer.js';
export {
  CONFIRMED_REGRESSION_CONFIDENCE,
  DEFAULT_MAX_FINDINGS,
  DEFAULT_MIN_CONFIDENCE,
  FLAG_CONTRADICTS,
  MAX_DIFF_CHARS,
  MAX_LISTED_CALLERS,
  MAX_POSSIBLE_FINDINGS,
  MAX_PR_DESCRIPTION_CHARS,
  MAX_RANKED_DECISIONS,
  MAX_SHOWN_DECISIONS,
  MIN_REGRESSION_CONFIDENCE,
  RANKER_SHORTLIST,
} from './reviewer.js';
export type { AgenticReviewerDeps, ReviewOutcome, ReviewRequest } from './reviewer.js';

export {
  AgentLoop,
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_RETRIES,
} from './agent-loop.js';
export type { AgentLoopOptions, AgentLoopResult } from './agent-loop.js';

export { AGENTIC_SYSTEM, AGENTIC_USER_PREFIX } from './prompts.js';
export { classifyMention, type MentionIntent } from './classify.js';
export {
  buildResponderPrompt,
  type PriorFinding,
  type ResponderDeps,
  type ResponderResult,
  type RespondRequest,
  respondToMention,
} from './responder.js';

export { FINDING_CATEGORIES, SEVERITIES, isFindingCategory, isSeverity } from './models.js';
export type { Finding, FindingCategory, Severity } from './models.js';

export {
  classifyPath,
  packDiff,
  reviewPaths,
  splitDiff,
  type DiffFile,
  type DiffFileKind,
  type PackedDiff,
} from './diff-pack.js';
export { ReviewContext, symbolIdentifier } from './review-context.js';

export { ImpactZoneTool } from './tools/impact-zone.js';
export { ReadFileContextTool } from './tools/read-file-context.js';
export { ReportFindingTool, quoteInDiff } from './tools/report-finding.js';
export { SearchDecisionsTool } from './tools/search-decisions.js';
export { err, ok, succeeded } from './tools/base.js';
export type { JsonSchema, Tool, ToolResult } from './tools/base.js';

export type {
  CodeGraphPort,
  DecisionRankerPort,
  DecisionScore,
  DecisionSearchResult,
  DecisionStorePort,
  ImpactNode,
  ImpactZone,
  SymbolLocation,
  WorkspaceFile,
  WorkspaceHit,
  WorkspacePort,
} from './ports.js';
