/**
 * runPortReview — the entry point for reviewer mode `'port'` (`REVIEWER_MODE=port`).
 * It assembles the three worker-side adapters (decision store, code graph,
 * workspace) and injects the host's cost-tracking model (`getModel`), drives
 * `@repo/reviewer-2`'s `AgenticReviewer`, and maps the Python-shaped
 * findings onto the host's `@repo/core` findings — returning the same
 * `ReviewResult` shape the loop/orchestrated reviewers do, so the review-pr
 * handler can post it through the identical `postReview` path.
 *
 * reviewer-2 owns its own system prompt, so (unlike the other modes) no prompt
 * loading is threaded here.
 */
import type {
  CallAttribution,
  CodeGraph,
  Finding as CoreFinding,
  DecisionRepository,
  Embedder,
  WorkspaceReader,
} from '@repo/core';
import type { GetModel, ReviewResult } from '@repo/reviewer';
import { AgenticReviewer } from '@repo/reviewer-2';
import { log } from '../logger.js';
import { CodeGraphAdapter } from './codegraph-adapter.js';
import { DecisionStoreAdapter } from './decision-store-adapter.js';
import { mapFindingToCore } from './finding-map.js';
import { WorkspaceAdapter } from './workspace-adapter.js';

export interface RunPortReviewInput {
  diff: string;
  /** PR title (author's stated intent). */
  title?: string;
  /** PR description/body (author's stated intent), when available. */
  prDescription?: string;
  /** Free-text steering from a manual `@tently review <instruction>` mention. */
  instruction?: string;
}

export interface RunPortReviewDeps {
  getModel: GetModel;
  decisions: DecisionRepository;
  embedder: Embedder;
  codeGraph: CodeGraph;
  workspace: WorkspaceReader;
  orgId: string;
  repoId: string;
  attribution: CallAttribution;
  /**
   * Merge base of the PR head and its base branch. Lets the code-graph adapter
   * resolve changed files to the symbols the diff actually touched
   * (`detectChanges`) instead of guessing them with a fuzzy path search — see
   * `codegraph-adapter.ts`. Optional so a caller without a checkout still runs.
   */
  mergeBase?: string;
  /** Precision floor; findings below this are dropped. Defaults to reviewer-2's own. */
  minConfidence?: number;
  /** Cap on findings kept after filtering. Defaults to reviewer-2's own. */
  maxFindings?: number;
  /** Hard turn cap for the agent loop. Defaults to reviewer-2's own. */
  maxIterations?: number;
}

export async function runPortReview(
  input: RunPortReviewInput,
  deps: RunPortReviewDeps,
): Promise<ReviewResult> {
  const store = new DecisionStoreAdapter({
    repo: deps.decisions,
    embedder: deps.embedder,
    orgId: deps.orgId,
    repoId: deps.repoId,
    attribution: deps.attribution,
  });
  const graph = new CodeGraphAdapter(deps.codeGraph, { mergeBase: deps.mergeBase });
  const workspace = new WorkspaceAdapter(deps.workspace, { baseRef: deps.mergeBase });

  const reviewer = new AgenticReviewer({
    model: deps.getModel('judge', deps.attribution),
    store,
    graph,
    workspace,
    minConfidence: deps.minConfidence,
    maxFindings: deps.maxFindings,
    maxIterations: deps.maxIterations,
  });

  const { findings, loop } = await reviewer.review(input.diff, {
    prTitle: input.title,
    prDescription: input.prDescription,
    instruction: input.instruction,
  });

  const mapped: CoreFinding[] = [];
  for (const finding of findings) {
    const core = mapFindingToCore(finding, { rawDiff: input.diff });
    if (core) mapped.push(core);
  }

  // Surface the loop's own tool-call + token accounting, correlated by traceId
  // so it lines up with the run's Langfuse trace (tagged `reviewer-2`). Per-call
  // token/cost also flows to Langfuse via the injected model's cost middleware.
  log.info('review: reviewer-2 loop', {
    orgId: deps.orgId,
    repoId: deps.repoId,
    pr: deps.attribution.pr,
    traceId: deps.attribution.traceId,
    iterations: loop.iterations,
    toolCallsMade: loop.toolCallsMade,
    toolCallsByName: loop.toolCallsByName,
    inputTokens: loop.totalInputTokens,
    outputTokens: loop.totalOutputTokens,
    terminatedByMaxIter: loop.terminatedByMaxIter,
    findingsReported: findings.length,
    findingsPosted: mapped.length,
  });

  return {
    findings: mapped,
    steps: loop.iterations,
    stopReason: loop.terminatedByMaxIter ? 'max_steps' : 'completed',
  };
}
